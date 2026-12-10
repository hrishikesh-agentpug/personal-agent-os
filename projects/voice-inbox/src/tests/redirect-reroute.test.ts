/**
 * A redirect asks the routing brain afresh (operator, 2026-12-09): "if a model
 * is specified explicitly use that, or else use the routing brain's decision".
 *
 * Real steer / enqueue path, real thread store and executor, real
 * `prepareLaneDispatch` + `decideLaneDispatch` + `runWithFailover`, real temp
 * ledger, fake worker subprocesses. Only the model ask is canned. The stored
 * carry says `wc`; a fresh ask ranks `wa` first — so which worker ran says
 * which one decided.
 *
 *   RR1 interrupt redirect            -> no carry, the ask sees the new words
 *   RR2 stop-and-resume redirect      -> same, and the session premise gate
 *                                        forks with the prior result
 *   RR3 redirect with an explicit pick -> the pick runs
 *   RR4 ordinary turn with a carry    -> carry passed (unchanged)
 *   RR5 queued redirect claimed later -> no carry, words visible
 *   RR6 follow-ups redirect item      -> no carry, words visible
 *   RR7 steer-time wake of a done record
 *   RR8 deadline steer woken into a done record
 *   RR9 the ask throws                -> carry used, still dispatched
 *   RR10 the ask fails open (no answer) -> carry used
 *   RR11 a LATER ordinary turn of a redirected record -> carry again
 *   RR12 a queued steer record claimed later fires itself
 *   RR13 a queued redirect woken into a finished record at claim time
 *   RR14 the redirect ended on a question; an ordinary follow-up woken into
 *        the same record applies its own route-line carry
 *   RR15 a deadline steer created fresh (nothing to wake)
 *   RR16 a deadline steer superseding a dead duplicate record
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnginePa, readManualSelectsFromLedger, type PaSurface } from '../channel-engine.js';
import { createTask, openLedger, upsertTenant } from '../ledger.js';
import { _setLaneLedgerSyncLedgerPathForTest } from '../lane-ledger-sync.js';
import { steerIntoPwaThreads, type PwaRouteEntry, type PwaThreadSteerPa } from '../pwa-thread-steer.js';
import {
  _waitForPwaFiresForTest,
  enqueueRouteRecord,
  pumpPwaThreads,
  type PwaThreadDeps,
} from '../pwa-thread-adapter.js';
import type { LaneDispatchInput } from '../../../../pa/dist/src/lib/model-router/dispatch-decision.js';
import type { TypeSafeRequest, TypeSafeResult } from '../../../../pa/dist/src/lib/typesafe-client.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');
const steerCompose = await import('../../../../pa/dist/src/lib/steer-compose.js');
const continuation = await import('../../../../pa/dist/src/lib/lane-engine/conversation-continuation.js');
const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');

const KEY = '0_5';
const CONV = 'vi-0000000000c1';
const RESOURCE = 'pwa-0_5-th1';
const WORDS = 'turn the report into a haiku about teal herons';
const CARRY = {
  v: 1,
  tier: 'rich_toolchain',
  score: 5,
  chain: ['wc', 'wb'],
  hops: [{ worker: 'wc' }],
  confidence: 'low',
};

let DIR = '';
let restoreEnv: (() => void) | undefined;

interface Harness {
  deps: PwaThreadDeps;
  decided: LaneDispatchInput[];
  asks: TypeSafeRequest[];
  warnings: string[];
  workdir: string;
  /** A ledger task of the conversation; returns its id. */
  task: (text: string, pick?: string) => string;
  close: (taskId: string, state?: string) => void;
}

function pinEnv(): void {
  const names: Record<string, string | undefined> = {
    PA_HOME: DIR,
    TYPESAFE_API_KEY: undefined,
    TYPESAFE_BASE_URL: undefined,
    PA_NOTIFY_DISABLED: '1',
  };
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(names)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  restoreEnv = () => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

function writeFleet(): void {
  const script = join(DIR, 'lane-worker.cjs');
  writeFileSync(script, [
    "const fs = require('node:fs');",
    'let d = "";',
    "process.stdin.on('data', (c) => { d += c; });",
    "process.stdin.on('end', () => {",
    "  const name = process.argv[2];",
    `  fs.writeFileSync(require('node:path').join(${JSON.stringify(DIR)}, 'ran-' + name + '.json'), JSON.stringify({ name, prompt: d }));`,
    "  process.stdout.write('lane worker done');",
    '});',
  ].join('\n'), 'utf8');
  const worker = (name: string, priority: number) => ({
    name,
    command: 'node',
    args: [script, name],
    input_mode: 'stdin-text',
    output_format: 'text',
    check: 'echo ok',
    rate_limit_patterns: [],
    priority,
    state_dir: '/nonexistent/path',
    state_pattern: '*.jsonl',
  });
  writeFileSync(join(DIR, 'config.yaml'), JSON.stringify({
    workers: [worker('wa', 1), worker('wb', 2), worker('wc', 3)],
    model_router: {
      table: [
        { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
        { worker: 'wb', max_tier: 'standard', max_score: 4 },
        { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
      ],
      shadow_path: join(DIR, 'shadow.jsonl'),
    },
  }), 'utf8');
}

/** A valid router answer ranking wa > wb > wc. */
function answer(req: TypeSafeRequest): TypeSafeResult {
  const answers: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(req.questions ?? {})) {
    if (q?.type !== 'choice') {
      answers[id] = { noul: 0.5 };
      continue;
    }
    const options = Object.keys((q as { criteria?: Record<string, unknown> }).criteria ?? {});
    if (options.length === 0) continue;
    const want = id === 'tier' ? 'quick_lookup' : id === 'score' ? '1' : id === 'chain' ? 'wa' : options[0];
    const choice = options.includes(want) ? want : options[0];
    const probabilities: Record<string, number> = {};
    for (const o of options) {
      const rank = ['wa', 'wb', 'wc'].indexOf(o);
      probabilities[o] = id === 'chain' && rank >= 0 ? 0.7 - rank * 0.2 : o === choice ? 0.9 : 0.05;
    }
    answers[id] = { type: 'choice', choice, probabilities, confidence: 0.9 };
  }
  return { ok: true, answers, usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, status: 200, retries: 0 } as TypeSafeResult;
}

async function harness(opts: { askFault?: 'throw' | 'no-answer' } = {}): Promise<Harness> {
  const viDir = join(DIR, 'voice-inbox');
  mkdirSync(viDir, { recursive: true });
  writeFleet();
  const ledger = join(viDir, 'ledger.sqlite');
  _setLaneLedgerSyncLedgerPathForTest(ledger);
  const db = openLedger(ledger);
  const tenant = upsertTenant(db, { telegramUserId: 7, telegramChatId: 7 }).tenant_id;
  db.close();

  const decided: LaneDispatchInput[] = [];
  const asks: TypeSafeRequest[] = [];
  const warnings: string[] = [];
  const log = (level: string, msg: string): void => {
    if (level === 'warn') warnings.push(msg);
  };
  const real = await loadEnginePa();
  const realDecide = real.decideLaneDispatch!;
  const pa: PaSurface = {
    ...real,
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    getProcessSnapshot: async () => new Map(),
    stopWorkerByResource: async () => 0,
    recordConversationOps: async () => {},
    decideLaneDispatch: async (input: LaneDispatchInput) => {
      decided.push(input);
      if (opts.askFault === 'throw' && input.carry === undefined) throw new Error('router exploded');
      return realDecide({
        ...input,
        ask: async (req: TypeSafeRequest) => {
          asks.push(req);
          return opts.askFault === 'no-answer'
            ? ({ ok: false, error: 'http', status: 500, latencyMs: 1, retries: 0 } as unknown as TypeSafeResult)
            : answer(req);
        },
      });
    },
  };
  const deps: PwaThreadDeps = {
    laneDeps: {
      pa,
      voiceInboxDir: viDir,
      paHomeDir: DIR,
      maxConcurrentPerLane: 1,
      logFn: log,
      readManualSelects: (ids) => readManualSelectsFromLedger(viDir, ids),
    },
    store,
    // Resume-on-close is another wave's behaviour: the fake workers never close tasks.
    engine: { ...engine, armCloseResume: async () => 'missing' as const },
    pwaLanes,
    log,
  };
  const withDb = <T>(fn: (d: ReturnType<typeof openLedger>) => T): T => {
    const d = openLedger(ledger);
    try {
      return fn(d);
    } finally {
      d.close();
    }
  };
  return {
    deps,
    decided,
    asks,
    warnings,
    workdir: join(DIR, 'topic-brains', KEY),
    task: (text, pick) => withDb((d) => {
      const id = createTask(d, tenant, { source: 'text', requestText: text }).task_id;
      if (pick !== undefined) d.prepare('UPDATE tasks SET manual_select = ? WHERE task_id = ?').run(JSON.stringify({ cli: pick }), id);
      return id;
    }),
    close: (id, state = 'done') => withDb((d) => {
      d.prepare('UPDATE tasks SET state = ? WHERE task_id = ?').run(state, id);
    }),
  };
}

/** A record of the conversation that already holds the intake carry. */
async function seed(
  h: Harness,
  status: 'running' | 'queued' | 'done',
  taskId: string,
  extra: { session?: { session_id: string; worker: string; started_at: string }; decision?: Record<string, unknown> } = {},
): Promise<string> {
  mkdirSync(h.workdir, { recursive: true });
  const created = await store.createThread(KEY, {
    title: 'Seeded turn',
    goal: 'write the quarterly report',
    workdir: h.workdir,
    voiceTaskIds: [taskId],
    conversationId: CONV,
    startQueued: true,
    pwa: { qId: 'rq-1', queuedTs: '2026-12-09T00:00:00.000Z', decision: extra.decision ?? CARRY },
  });
  assert.ok(created.ok);
  const id = created.ok ? created.thread.id : '';
  if (status !== 'queued') {
    await store.updateThread(KEY, id, {
      status,
      ...(extra.session !== undefined ? { session: extra.session } : {}),
      ...(status === 'done' ? { lastResult: 'the report is written' } : {}),
    });
  }
  return id;
}

/** A resumable claude session under the temp session home. */
function writeSession(workdir: string): { session_id: string; worker: string; started_at: string } {
  sessionResume._setSessionHomeDirForTest(join(DIR, 'session-home'));
  const sessionId = '11111111-2222-3333-4444-555555555555';
  const path = sessionResume.claudeSessionPath(sessionId, workdir);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '{}\n', 'utf8');
  return { session_id: sessionId, worker: 'claude', started_at: new Date().toISOString() };
}

function entry(taskId: string, mode: 'interrupt' | 'queue'): PwaRouteEntry {
  return {
    q_id: 'rq-9',
    ts: '2026-12-09T00:01:00.000Z',
    task_id: taskId,
    chat_id: 0,
    thread_id: 5,
    text: WORDS,
    kind: 'steer',
    steer_mode: mode,
    steer_conversation: CONV,
    ref_id: 's-test0000000',
  };
}

function steerPa(running: boolean): PwaThreadSteerPa {
  return {
    voiceInboxConversationState: () => ({
      workerResource: running ? RESOURCE : null,
      workerDispatchId: running ? 'disp-1' : null,
      taskIds: [],
    }),
    voiceInboxTaskStates: () => new Map(),
    stopWorkerByResource: async () => 1,
    extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
    PWA_LANE_RESOURCE_RE: entries.PWA_LANE_RESOURCE_RE,
    STEER_PREFIX_INTERRUPT: entries.STEER_PREFIX_INTERRUPT,
    STEER_MESSAGE_MAX: entries.STEER_MESSAGE_MAX,
    steerPrefixFor: entries.steerPrefixFor,
    composeInterruptPrompt: steerCompose.composeInterruptPrompt,
  } as PwaThreadSteerPa;
}

async function settle(): Promise<void> {
  await _waitForPwaFiresForTest();
  await engine._waitForThreadExecutionsForTest();
  await _waitForPwaFiresForTest();
}

function ran(): string[] {
  return readdirSync(DIR).filter((f) => f.startsWith('ran-')).map((f) => f.slice(4, -5)).sort();
}

function promptOf(worker: string): string {
  return (JSON.parse(readFileSync(join(DIR, `ran-${worker}.json`), 'utf8')) as { prompt: string }).prompt;
}

function assertFreshAsk(h: Harness): void {
  assert.equal(h.decided.length, 1, 'one decision for the redirect turn');
  assert.equal(h.decided[0].carry, undefined, 'a redirect never passes the stored carry');
  assert.ok(h.decided[0].laneText.includes(WORDS), `laneText carries the redirect: ${h.decided[0].laneText}`);
  assert.equal(h.asks.length, 1, 'the routing brain was asked');
  assert.ok(JSON.stringify(h.asks[0]).includes(WORDS), 'the brain saw the redirect words');
}

describe('redirects re-route like regular prompts', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'vi-redirect-reroute-'));
    pinEnv();
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
  });

  afterEach(async () => {
    await settle();
    continuation._setLaneLedgerReaderForTest(undefined);
    sessionResume._setSessionHomeDirForTest(undefined);
    _setLaneLedgerSyncLedgerPathForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    restoreEnv?.();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('RR1: an interrupt redirect asks the brain afresh', async () => {
    const h = await harness();
    const first = h.task('write the quarterly report');
    await seed(h, 'running', first);
    const res = await steerIntoPwaThreads(entry(h.task(WORDS), 'interrupt'), { pa: steerPa(true), thread: h.deps });
    assert.equal(res.outcome, 'interrupted-dispatch');
    await settle();
    assertFreshAsk(h);
    assert.deepEqual(ran(), ['wa'], "the fresh answer ran, not the carry's wc");
  });

  it('RR2: stop-and-resume asks afresh; a different assistant forks with the prior result', async () => {
    const h = await harness();
    const first = h.task('write the quarterly report');
    await seed(h, 'running', first, {
      session: writeSession(h.workdir),
      decision: { ...CARRY, chain: ['claude', 'wc'], hops: [{ worker: 'claude' }] },
    });
    const res = await steerIntoPwaThreads(entry(h.task(WORDS), 'interrupt'), {
      pa: steerPa(true),
      thread: h.deps,
      steerResume: () => true,
    });
    assert.equal(res.outcome, 'interrupted-dispatch');
    assert.equal((await store.getThread(KEY, 't-1'))?.goal, 'write the quarterly report', 'resume arm: goal untouched');
    await settle();
    assertFreshAsk(h);
    assert.deepEqual(ran(), ['wa']);
    assert.ok(promptOf('wa').includes('## Prior result'), 'the premise gate forked');
    assert.ok(promptOf('wa').includes(WORDS));
  });

  it('RR3: an explicit pick on the redirect wins', async () => {
    const h = await harness();
    await seed(h, 'running', h.task('write the quarterly report'));
    await steerIntoPwaThreads(entry(h.task(WORDS, 'wb'), 'interrupt'), { pa: steerPa(true), thread: h.deps });
    await settle();
    assert.equal(h.decided[0].carry, undefined, 'no carry');
    assert.deepEqual(ran(), ['wb'], 'the picked worker ran');
  });

  it('RR4: an ordinary turn still applies its carry', async () => {
    const h = await harness();
    await seed(h, 'queued', h.task('write the quarterly report'));
    await pumpPwaThreads(KEY, h.deps);
    await settle();
    assert.equal(h.decided.length, 1);
    assert.equal(h.decided[0].carry?.chain?.[0], 'wc');
    assert.equal(h.decided[0].laneText, 'write the quarterly report', 'laneText unchanged');
    assert.equal(h.asks.length, 0);
    assert.deepEqual(ran(), ['wc']);
  });

  it('RR5: a queued redirect claimed later asks afresh', async () => {
    const h = await harness();
    const id = await seed(h, 'running', h.task('write the quarterly report'));
    const res = await steerIntoPwaThreads(entry(h.task(WORDS), 'queue'), { pa: steerPa(true), thread: h.deps });
    assert.equal(res.outcome, 'queued-into-lane');
    assert.equal(h.decided.length, 0, 'nothing dispatched yet');
    await store.updateThread(KEY, id, { status: 'queued' });
    await pumpPwaThreads(KEY, h.deps);
    await settle();
    assertFreshAsk(h);
    assert.deepEqual(ran(), ['wa']);
  });

  it('RR6: a follow-ups redirect item asks afresh', async () => {
    const h = await harness();
    const id = await seed(h, 'queued', h.task('write the quarterly report'));
    const taskId = h.task(WORDS);
    const added = await store.addPendingItem(KEY, id, { id: taskId, kind: 'redirect', text: WORDS, taskIds: [taskId] });
    assert.ok(added.ok);
    await pumpPwaThreads(KEY, h.deps);
    await settle();
    assertFreshAsk(h);
    assert.deepEqual(ran(), ['wa']);
  });

  it('RR7: a steer that wakes a finished record asks afresh', async () => {
    const h = await harness();
    const first = h.task('write the quarterly report');
    await seed(h, 'done', first);
    const second = h.task(WORDS);
    continuation._setLaneLedgerReaderForTest(() => ({ conversationId: CONV, taskIds: [second, first], openTaskIds: new Set([second]) }));
    await store.updateThread(KEY, 't-1', { session: writeSession(h.workdir) });
    const res = await steerIntoPwaThreads(entry(second, 'queue'), { pa: steerPa(false), thread: h.deps });
    assert.equal(res.outcome, 'queued-into-lane');
    await settle();
    assert.equal((await store.listThreads(KEY)).length, 1, 'woken, not spawned');
    assertFreshAsk(h);
  });

  it('RR8: a deadline steer woken into a finished record asks afresh', async () => {
    const h = await harness();
    const first = h.task('write the quarterly report');
    await seed(h, 'done', first);
    const second = h.task(WORDS);
    continuation._setLaneLedgerReaderForTest(() => ({ conversationId: CONV, taskIds: [second, first], openTaskIds: new Set([second]) }));
    await store.updateThread(KEY, 't-1', { session: writeSession(h.workdir) });
    await enqueueRouteRecord({ ...entry(second, 'queue'), steer_mode: 'queue' }, h.deps);
    await settle();
    assert.equal((await store.listThreads(KEY)).length, 1, 'woken, not spawned');
    assertFreshAsk(h);
  });

  it('RR9: the ask throws -> the carry serves the redirect', async () => {
    const h = await harness({ askFault: 'throw' });
    await seed(h, 'running', h.task('write the quarterly report'));
    await steerIntoPwaThreads(entry(h.task(WORDS), 'interrupt'), { pa: steerPa(true), thread: h.deps });
    await settle();
    assert.deepEqual(h.decided.map((d) => d.carry?.chain?.[0]), [undefined, 'wc']);
    assert.deepEqual(ran(), ['wc']);
    assert.ok(h.warnings.some((w) => w.includes('redirect')), h.warnings.join('\n'));
  });

  it('RR10: the brain gives no answer -> the carry serves the redirect', async () => {
    const h = await harness({ askFault: 'no-answer' });
    await seed(h, 'running', h.task('write the quarterly report'));
    await steerIntoPwaThreads(entry(h.task(WORDS), 'interrupt'), { pa: steerPa(true), thread: h.deps });
    await settle();
    assert.deepEqual(h.decided.map((d) => d.carry?.chain?.[0]), [undefined, 'wc']);
    assert.deepEqual(ran(), ['wc']);
    assert.ok(h.warnings.some((w) => w.includes('redirect')), h.warnings.join('\n'));
  });

  it('RR11: once the redirect is answered, a later turn of the record applies the carry again', async () => {
    const h = await harness();
    const first = h.task('write the quarterly report');
    const id = await seed(h, 'running', first);
    const redirect = h.task(WORDS);
    await steerIntoPwaThreads(entry(redirect, 'interrupt'), { pa: steerPa(true), thread: h.deps });
    await settle();
    h.close(first);
    h.close(redirect);
    const later = h.task('now thank them');
    await store.appendVoiceTaskIds(KEY, id, [later], { newFirst: true });
    await store.queueThreadInput(KEY, id, 'now thank them');
    await store.updateThread(KEY, id, { status: 'queued' });
    h.decided.length = 0;
    await pumpPwaThreads(KEY, h.deps);
    await settle();
    assert.equal(h.decided.length, 1);
    assert.equal(h.decided[0].carry?.chain?.[0], 'wc', 'an ordinary turn again');
  });

  /** A queued-steer record of the finished conversation, not yet claimed. */
  async function queuedSteer(h: Harness): Promise<string> {
    const first = h.task('write the quarterly report');
    await seed(h, 'done', first);
    await store.updateThread(KEY, 't-1', { session: writeSession(h.workdir) });
    const second = h.task(WORDS);
    continuation._setLaneLedgerReaderForTest(() => ({ conversationId: CONV, taskIds: [second, first], openTaskIds: new Set([second]) }));
    // Steer time: no continuation seam and no claiming -> a queued steer record.
    const cont = h.deps.laneDeps.pa.continueLaneConversation;
    h.deps.laneDeps.pa.continueLaneConversation = undefined;
    h.deps.laneDeps.isActiveFn = () => false;
    await steerIntoPwaThreads(entry(second, 'queue'), { pa: steerPa(false), thread: h.deps });
    assert.equal((await store.listThreads(KEY)).length, 2);
    h.deps.laneDeps.pa.continueLaneConversation = cont;
    h.deps.laneDeps.isActiveFn = undefined;
    return second;
  }

  it('RR12: a queued steer record claimed later fires itself and asks afresh', async () => {
    const h = await harness();
    await queuedSteer(h);
    await pumpPwaThreads(KEY, h.deps);
    await settle();
    assertFreshAsk(h);
    assert.deepEqual(ran(), ['wa']);
  });

  it('RR13: a claim-time wake moves the redirect mark to the woken record', async () => {
    const h = await harness();
    const second = await queuedSteer(h);
    // The real decider picks the claimed record as its own incumbent and
    // declines, so the accepted wake is stood in (as pwa-claim-continuation does).
    h.deps.laneDeps.pa.continueLaneConversation = async ({ text }) => {
      await store.appendVoiceTaskIds(KEY, 't-1', [second], { newFirst: true });
      await store.queueThreadInput(KEY, 't-1', text);
      await store.updateThread(KEY, 't-1', { status: 'queued' });
      return { ok: true, threadId: 't-1', mode: 'wake', threadN: 1 };
    };
    await pumpPwaThreads(KEY, h.deps);
    // The woken incumbent is fired by a pump the claim gate does not await.
    for (let i = 0; i < 200 && h.decided.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    await settle();
    assert.equal((await store.getThread(KEY, 't-2'))?.status, 'cancelled', 'woken into the incumbent');
    assertFreshAsk(h);
    assert.deepEqual(ran(), ['wa']);
  });

  it('RR14: a redirect waiting on its question does not take the carry from an ordinary follow-up', async () => {
    const h = await harness();
    const first = h.task('write the quarterly report');
    await seed(h, 'running', first);
    const redirect = h.task(WORDS);
    await steerIntoPwaThreads(entry(redirect, 'interrupt'), { pa: steerPa(true), thread: h.deps });
    await settle();
    assertFreshAsk(h);
    // The redirect turn ended by asking the operator a question.
    h.close(first);
    h.close(redirect, 'awaiting_input');
    await store.updateThread(KEY, 't-1', { status: 'done', session: writeSession(h.workdir) });
    // An ORDINARY new prompt of the conversation (no steer) wakes the record
    // and brings the brain's own answer for its words on the route line.
    const later = h.task('also list the open risks');
    continuation._setLaneLedgerReaderForTest(() => ({
      conversationId: CONV,
      taskIds: [later, redirect, first],
      openTaskIds: new Set([later, redirect]),
    }));
    h.decided.length = 0;
    h.asks.length = 0;
    const base = entry(later, 'queue');
    await enqueueRouteRecord({
      q_id: 'rq-10',
      ts: '2026-12-09T00:05:00.000Z',
      task_id: later,
      chat_id: base.chat_id,
      thread_id: base.thread_id,
      text: 'also list the open risks',
      // Head = the captured session's CLI, so the continuation wakes (cli check).
      decision: { ...CARRY, chain: ['claude', 'wb'], hops: [{ worker: 'claude' }] },
    } as Parameters<typeof enqueueRouteRecord>[0], h.deps);
    await settle();
    assert.equal((await store.listThreads(KEY)).length, 1, 'woken, not spawned');
    assert.ok((await store.getThread(KEY, 't-1'))?.voiceTaskIds?.includes(redirect), 'the waiting redirect task rides the woken record');
    assert.equal(h.decided.length, 1);
    assert.equal(h.decided[0].carry?.chain?.[0], 'claude', "the follow-up's own carry is applied");
    assert.equal(h.asks.length, 0, 'no second classification');
  });

  /** A deadline steer whose route line carries a stored decision. */
  function deadline(taskId: string): Parameters<typeof enqueueRouteRecord>[0] {
    return { ...entry(taskId, 'queue'), steer_mode: 'queue', decision: CARRY } as Parameters<typeof enqueueRouteRecord>[0];
  }

  it('RR15: a deadline steer with nothing to wake is created and asks afresh', async () => {
    const h = await harness();
    const second = h.task(WORDS);
    continuation._setLaneLedgerReaderForTest(() => ({ conversationId: CONV, taskIds: [second], openTaskIds: new Set([second]) }));
    await enqueueRouteRecord(deadline(second), h.deps);
    await settle();
    const recs = await store.listThreads(KEY);
    assert.equal(recs.length, 1, 'created');
    assert.equal(recs[0].pwa?.steer, 'deadline');
    assert.equal(recs[0].pwa?.decision !== undefined, true, 'the line carry is stored');
    assertFreshAsk(h);
    assert.deepEqual(ran(), ['wa']);
  });

  it('RR16: a deadline steer superseding a dead duplicate asks afresh', async () => {
    const h = await harness();
    const second = h.task(WORDS);
    await seed(h, 'running', second);
    continuation._setLaneLedgerReaderForTest(() => ({ conversationId: CONV, taskIds: [second], openTaskIds: new Set([second]) }));
    // The covering record is provably dead (liveness stood in; the grace is 60 s of wall clock).
    h.deps.durability = {
      laneLiveness: {
        classifyLaneRun: () => ({ kind: 'dead' }),
        resolveWorkerStartDeadlineMs: () => 1,
        LANE_LIVENESS_GRACE_MS: 0,
      } as unknown as NonNullable<PwaThreadDeps['durability']>['laneLiveness'],
      taskStates: () => new Map(),
    };
    await enqueueRouteRecord(deadline(second), h.deps);
    await settle();
    assert.equal((await store.getThread(KEY, 't-1'))?.status, 'cancelled', 'the duplicate was superseded');
    assert.equal((await store.getThread(KEY, 't-2'))?.pwa?.steer, 'deadline');
    assertFreshAsk(h);
    assert.deepEqual(ran(), ['wa']);
  });
});
