/**
 * Answer turns re-route like redirects (operator, 2026-12-09): "When resuming
 * conversation after question was asked, routing brain should be employed
 * again to see if turn model needs to be changed esp. if user inputs calls it
 * out e.g. a more complex operation needs to be performed than expected."
 *
 * Real producer (`createInputRequest` + `answerAndResume`), real steer path,
 * real thread store and executor, real `prepareLaneDispatch` +
 * `decideLaneDispatch`, real temp ledger, fake worker subprocesses. Only the
 * model ask is canned. The stored carry says `wc`; a fresh ask ranks `wa`
 * first, so which worker ran says which one decided.
 *
 *   A1 answer turn asks afresh, answer < question < request
 *   A2 explicit pick wins            A3 secret keeps the carry, no ask
 *   A4/A5 later ordinary turns keep their own carry
 *   A6 failed ask falls back with one warn   A7/A8 progress log rides the ask
 *   A9/A10 the create arm's FRESH run asks with the answer, and so does its
 *   retry while the task is open (verify 2026-12-09)
 *   T1-T13 readAnswerTurn by answer kind and open-task checks
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnginePa, readManualSelectsFromLedger, type PaSurface } from '../channel-engine.js';
import { appendEvent, createInputRequest, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { answerAndResume, answerTurnPaths, readAnswerTurn } from '../answer-resume.js';
import { buildAnswerPointerText } from '../bridge-writer.js';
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
  /** The carry head of each decide input (undefined = asked afresh). */
  decided: Array<string | undefined>;
  /** Each FULL decide input. */
  inputs: LaneDispatchInput[];
  asks: TypeSafeRequest[];
  warnings: string[];
  workdir: string;
  /** A ledger task of the conversation; returns its id. */
  task: (text: string, pick?: string) => string;
  close: (taskId: string, state?: string) => void;
  tenant: string;
  withDb: <T>(fn: (d: ReturnType<typeof openLedger>) => T) => T;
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

  const decided: Array<string | undefined> = [];
  const inputs: LaneDispatchInput[] = [];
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
    ...{ voiceInboxProgressLog: (await import('../../../../pa/dist/src/lib/voice-inbox-ledger.js')).voiceInboxProgressLog },
    decideLaneDispatch: async (input: LaneDispatchInput) => {
      decided.push(input.carry?.chain?.[0]);
      inputs.push(input);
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
    inputs,
    tenant,
    withDb,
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

const ORIGINAL = "Update the budget sheet with this month's numbers";
const QUESTION = 'Which sheet should I update, the 2026 budget or the forecast?';
const ANSWER = 'Neither. Rebuild the whole quarterly model from the raw bank exports and reconcile every account';
const SECRET = 'fake-S3CRET-do-not-route-7731';
const LEAD = `The operator answered: ${ANSWER}\nThe question was: ${QUESTION}\nThe original request follows.`;

function viDirOf(): string {
  return join(DIR, 'voice-inbox');
}

function answersDir(): string {
  return join(viDirOf(), 'answers');
}

function lastQueueLine(): Record<string, unknown> {
  const pwa = join(viDirOf(), 'route-queue-pwa.jsonl');
  const path = existsSync(pwa) ? pwa : join(viDirOf(), 'route-queue.jsonl');
  const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l !== '');
  return JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
}

interface Flow {
  task: string;
  requestId: string;
  line: Record<string, unknown>;
}

type FlowKind = { kind: string; params: Record<string, unknown>; value: string };

const TEXT: FlowKind = { kind: 'text', params: {}, value: ANSWER };

/** The REAL producer: a running task asks, the operator answers, the answer's steer line is delivered. */
async function answerFlow(
  h: Harness,
  fk: FlowKind,
  opts: { pick?: string; steps?: string[]; deliver?: boolean } = {},
): Promise<Flow> {
  const task = h.task(ORIGINAL, opts.pick);
  h.withDb((d) => {
    transitionTask(d, h.tenant, task, 'routed', { eventKind: 'task.routed', routedTo: KEY, routingReason: 'test' });
    transitionTask(d, h.tenant, task, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
    for (const step of opts.steps ?? []) appendEvent(d, h.tenant, task, 'task.progress', { payload: { step } });
  });
  await seed(h, 'done', task, { session: writeSession(h.workdir) });
  continuation._setLaneLedgerReaderForTest(() => ({ conversationId: CONV, taskIds: [task], openTaskIds: new Set([task]) }));
  const requestId = h.withDb((d) => createInputRequest(d, h.tenant, task, { kind: fk.kind, prompt: QUESTION, params: fk.params }).request.request_id);
  await h.withDb((d) => answerAndResume(d, h.tenant, task, requestId, { kind: 'value', value: fk.value }, {
    routeQueuePath: join(viDirOf(), 'route-queue.jsonl'),
    answersDir: answersDir(),
  }));
  const line = lastQueueLine();
  if (opts.deliver !== false) {
    const res = await steerIntoPwaThreads(
      {
        q_id: String(line['q_id']),
        ts: String(line['ts']),
        task_id: task,
        chat_id: Number(line['chat_id']),
        thread_id: Number(line['thread_id']),
        text: String(line['text']),
        kind: 'steer',
        steer_mode: 'answer',
        steer_conversation: CONV,
        ref_id: String(line['ref_id']),
      },
      { pa: steerPa(false), thread: h.deps },
    );
    assert.equal(res.outcome, 'queued-into-lane', `the answer is delivered: ${res.outcome}`);
    await settle();
  }
  return { task, requestId, line };
}

function warnsMatching(h: Harness, re: RegExp): string[] {
  return h.warnings.filter((w) => re.test(w));
}

describe('answer turns re-route like redirects', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'vi-answer-reroute-'));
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

  it('A1: an answer turn asks the routing brain afresh with the answer, its question, then the request', async () => {
    const h = await harness();
    const f = await answerFlow(h, TEXT);
    assert.equal(h.inputs.length, 1, 'one decision');
    assert.equal(h.inputs[0]!.carry, undefined, 'no stored carry');
    assert.equal(h.inputs[0]!.leadText, LEAD);
    assert.equal(h.asks.length, 1, 'the routing brain was asked');
    const text = (h.asks[0] as unknown as { state: { text: string } }).state.text;
    const a = text.indexOf(ANSWER);
    const q = text.indexOf(QUESTION);
    const o = text.indexOf(ORIGINAL);
    assert.ok(a >= 0 && q > a && o > q, `answer < question < request in the ask text: ${a} ${q} ${o}`);
    assert.deepEqual(ran(), ['wa'], "the fresh answer ran, not the carry's wc");
    assert.ok(promptOf('wa').includes(`Answer for ${f.requestId} is at `), 'the worker still gets the pointer');
  });

  it('A2: an explicit pick still wins on an answer turn', async () => {
    const h = await harness();
    await answerFlow(h, TEXT, { pick: 'wb' });
    assert.equal(h.inputs[0]!.carry, undefined);
    assert.deepEqual(ran(), ['wb']);
  });

  it('A3: a secret answer keeps the stored decision and reaches no ask', async () => {
    const h = await harness();
    await answerFlow(h, { kind: 'secret', params: {}, value: SECRET });
    assert.equal(h.decided[0], 'wc');
    assert.equal(h.asks.length, 0);
    assert.equal(h.inputs[0]!.leadText, undefined);
    assert.deepEqual(ran(), ['wc']);
    const shadow = existsSync(join(DIR, 'shadow.jsonl')) ? readFileSync(join(DIR, 'shadow.jsonl'), 'utf8') : '';
    for (const [name, blob] of [
      ['inputs', JSON.stringify(h.inputs)],
      ['asks', JSON.stringify(h.asks)],
      ['prompt', promptOf('wc')],
      ['shadow', shadow],
    ] as const) {
      assert.ok(!blob.includes(SECRET), `the secret never reaches ${name}`);
    }
  });

  /** After the answered task closes, a follow-up of the same conversation is woken into the record. */
  async function ordinaryFollowUp(h: Harness, f: Flow): Promise<void> {
    await store.updateThread(KEY, 't-1', { status: 'done', session: writeSession(h.workdir) });
    const later = h.task('also list the open risks');
    continuation._setLaneLedgerReaderForTest(() => ({ conversationId: CONV, taskIds: [later, f.task], openTaskIds: new Set([later]) }));
    h.decided.length = 0;
    h.inputs.length = 0;
    const base = entry(later, 'queue');
    await enqueueRouteRecord({
      q_id: 'rq-10',
      ts: '2026-12-09T00:05:00.000Z',
      task_id: later,
      chat_id: base.chat_id,
      thread_id: base.thread_id,
      text: 'also list the open risks',
      decision: { ...CARRY, chain: ['claude', 'wb'], hops: [{ worker: 'claude' }] },
    } as Parameters<typeof enqueueRouteRecord>[0], h.deps);
    await settle();
  }

  it('A4: after the answered task closes, an ordinary follow-up keeps its own stored decision', async () => {
    const h = await harness();
    const f = await answerFlow(h, TEXT);
    h.close(f.task);
    await ordinaryFollowUp(h, f);
    assert.equal(h.inputs.length, 1);
    assert.equal(h.inputs[0]!.carry?.chain?.[0], 'claude', "the follow-up's own carry");
    assert.equal(h.inputs[0]!.leadText, undefined);
    assert.equal(h.asks.length, 1, "only the answer turn's ask");
  });

  it('A5: an answer turn that asks a new question does not re-route the next ordinary turn', async () => {
    const h = await harness();
    const f = await answerFlow(h, TEXT);
    h.withDb((d) => createInputRequest(d, h.tenant, f.task, { kind: 'text', prompt: 'And which month?', params: {} }));
    await ordinaryFollowUp(h, f);
    assert.equal(h.inputs.length, 1);
    assert.equal(h.inputs[0]!.carry?.chain?.[0], 'claude');
    assert.equal(h.inputs[0]!.leadText, undefined);
    assert.equal(h.asks.length, 1);
  });

  for (const fault of ['throw', 'no-answer'] as const) {
    it(`A6: a failed answer ask (${fault}) falls back to the stored decision with one warn line`, async () => {
      const h = await harness({ askFault: fault });
      await answerFlow(h, TEXT);
      assert.deepEqual(h.decided, [undefined, 'wc']);
      assert.deepEqual(ran(), ['wc']);
      assert.equal(warnsMatching(h, /^answer routing ask gave no answer for /).length, 1, h.warnings.join('\n'));
    });
  }

  it('A7: a redirect’s fresh ask carries the redirected task’s progress; its shadow line the count', async () => {
    const h = await harness();
    const first = h.task('write the quarterly report');
    h.withDb((d) => {
      transitionTask(d, h.tenant, first, 'routed', { eventKind: 'task.routed', routedTo: KEY, routingReason: 'test' });
      transitionTask(d, h.tenant, first, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
      const put = (payload: Record<string, unknown>): void => { appendEvent(d, h.tenant, first, 'task.progress', { payload }); };
      for (let i = 1; i <= 10; i++) {
        put({ step: `Checked part ${String(i).padStart(2, '0')} of the ledger` });
        if (i === 2) put({ steer_outcome: 'landed' });
        if (i === 4) put({ step: 'started' });
        if (i === 6) put({ turn_group: 'g1' });
        if (i === 8) put({ worker_resource: 'x' });
      }
    });
    await seed(h, 'running', first);
    await steerIntoPwaThreads(entry(h.task(WORDS), 'interrupt'), { pa: steerPa(true), thread: h.deps });
    await settle();
    const want = Array.from({ length: 8 }, (_, i) => `Checked part ${String(i + 3).padStart(2, '0')} of the ledger`);
    assert.deepEqual(h.inputs[0]!.progressLog, want);
    assert.deepEqual((h.asks[0] as unknown as { state: Record<string, unknown> }).state['progress_log'], want);
    const shadow = readFileSync(join(DIR, 'shadow.jsonl'), 'utf8');
    const lines = shadow.split('\n').filter((l) => l !== '');
    assert.equal((JSON.parse(lines[lines.length - 1]!) as { progressLines?: number }).progressLines, 8);
    assert.ok(!shadow.includes('Checked part'), 'no progress text in the shadow file');
  });

  it('A8: an answer turn’s fresh ask carries the answered task’s progress', async () => {
    const h = await harness();
    await answerFlow(h, TEXT, { steps: ['p1', 'p2', 'p3'] });
    assert.deepEqual(h.inputs[0]!.progressLog, ['p1', 'p2', 'p3']);
  });

  /** Verify 2026-12-09: the answer's CREATE arm — no record of the conversation
   *  to wake, so the steer mints a record whose goal carries the pointer and
   *  whose first run is FRESH (the turn's own text is the goal, SPEC §1.2). */
  async function answerFlowCreate(h: Harness): Promise<{ task: string; requestId: string; recId: string }> {
    const task = h.task(ORIGINAL);
    h.withDb((d) => {
      transitionTask(d, h.tenant, task, 'routed', { eventKind: 'task.routed', routedTo: KEY, routingReason: 'test' });
      transitionTask(d, h.tenant, task, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
    });
    continuation._setLaneLedgerReaderForTest(() => ({ conversationId: CONV, taskIds: [task], openTaskIds: new Set([task]) }));
    const requestId = h.withDb((d) => createInputRequest(d, h.tenant, task, { kind: 'text', prompt: QUESTION, params: {} }).request.request_id);
    await h.withDb((d) => answerAndResume(d, h.tenant, task, requestId, { kind: 'value', value: ANSWER }, {
      routeQueuePath: join(viDirOf(), 'route-queue.jsonl'),
      answersDir: answersDir(),
    }));
    const line = lastQueueLine();
    const res = await steerIntoPwaThreads(
      {
        q_id: String(line['q_id']),
        ts: String(line['ts']),
        task_id: task,
        chat_id: Number(line['chat_id']),
        thread_id: Number(line['thread_id']),
        text: String(line['text']),
        kind: 'steer',
        steer_mode: 'answer',
        steer_conversation: CONV,
        ref_id: String(line['ref_id']),
      },
      { pa: steerPa(false), thread: h.deps },
    );
    assert.equal(res.outcome, 'queued-into-topic', `the answer is delivered by the create arm: ${res.outcome}`);
    await settle();
    const recs = await store.listThreads(KEY);
    assert.equal(recs.length, 1, 'the create arm minted one record');
    assert.ok(recs[0]!.goal.includes(`Answer for ${requestId} is at `), 'the pointer rides the goal');
    return { task, requestId, recId: recs[0]!.id };
  }

  it('A9: an answer delivered by the create arm (a fresh run) asks with the answer leading', async () => {
    const h = await harness();
    await answerFlowCreate(h);
    assert.equal(h.inputs.length, 1, 'one decision');
    assert.equal(h.inputs[0]!.leadText, LEAD);
    const text = (h.asks[0] as unknown as { state: { text: string } }).state.text;
    const a = text.indexOf(ANSWER);
    const o = text.indexOf(ORIGINAL);
    assert.ok(a >= 0 && o > a, `answer < request in the ask text: ${a} ${o}`);
  });

  // A closed task's record is never re-dispatched (probed 2026-12-09), so the
  // task-open check of readAnswerTurn is pinned by T12/T13; A10 pins SPEC P2:
  // a fresh re-run of the answer record while its task is open is a RETRY of
  // the same turn, and asks afresh again (as a redirect retry does).
  it('A10: a retry of the create-arm answer turn (task still open) asks afresh again', async () => {
    const h = await harness();
    const f = await answerFlowCreate(h);
    h.inputs.length = 0;
    await store.updateThread(KEY, f.recId, { status: 'queued' });
    await pumpPwaThreads(KEY, h.deps);
    await settle();
    assert.equal(h.inputs.length, 1, 'the record ran again, fresh, on the same goal');
    assert.equal(h.inputs[0]!.leadText, LEAD);
  });
});

describe('readAnswerTurn', () => {
  let ledgerDb: ReturnType<typeof openLedger> | undefined;
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'vi-answer-turn-kinds-'));
    mkdirSync(join(DIR, 'voice-inbox'), { recursive: true });
  });
  afterEach(() => {
    ledgerDb?.close();
    ledgerDb = undefined;
    rmSync(DIR, { recursive: true, force: true });
  });

  function setup(): { db: ReturnType<typeof openLedger>; tenant: string; task: string } {
    const db = openLedger(join(viDirOf(), 'ledger.sqlite'));
    ledgerDb = db;
    const tenant = upsertTenant(db, { telegramUserId: 7, telegramChatId: 7 }).tenant_id;
    const task = createTask(db, tenant, { source: 'text', requestText: ORIGINAL }).task_id;
    transitionTask(db, tenant, task, 'routed', { eventKind: 'task.routed', routedTo: KEY, routingReason: 'test' });
    transitionTask(db, tenant, task, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
    return { db, tenant, task };
  }

  async function ask(
    s: ReturnType<typeof setup>,
    kind: string,
    params: Record<string, unknown>,
    answer: { kind: 'value'; value: string } | { kind: 'pointer'; pointer: string },
  ): Promise<{ id: string; text: string }> {
    const id = createInputRequest(s.db, s.tenant, s.task, { kind, prompt: QUESTION, params }).request.request_id;
    await answerAndResume(s.db, s.tenant, s.task, id, answer, {
      routeQueuePath: join(viDirOf(), 'route-queue.jsonl'),
      answersDir: answersDir(),
    });
    return { id, text: String(lastQueueLine()['text']) };
  }

  const read = (text: string, held: string[]) => readAnswerTurn(text, held, answerTurnPaths(viDirOf()));
  const lead = (v: string): string => `The operator answered: ${v}\nThe question was: ${QUESTION}\nThe original request follows.`;

  it('T1: a text answer', async () => {
    const s = setup();
    const { id, text } = await ask(s, 'text', {}, { kind: 'value', value: 'Use the forecast tab' });
    assert.deepEqual(read(text, [s.task]), { kind: 'answer', requestIds: [id], leadText: lead('Use the forecast tab') });
  });

  it('T2: a confirm answer reads yes', async () => {
    const s = setup();
    const { text } = await ask(s, 'confirm', {}, { kind: 'value', value: 'true' });
    const r = read(text, [s.task]);
    assert.ok(r?.kind === 'answer' && r.leadText.startsWith('The operator answered: yes\n'));
  });

  it('T3: a form answer lists its steps', async () => {
    const s = setup();
    const step = (id: string) => ({ id, title: id, decide: `pick ${id}`, options: [{ label: 'a', note: 'n' }, { label: 'b', note: 'n' }] });
    const { text } = await ask(s, 'form', { steps: [step('scope'), step('when')] },
      { kind: 'value', value: JSON.stringify({ steps: { scope: 'all accounts', when: 'today' }, files: {} }) });
    const r = read(text, [s.task]);
    assert.ok(r?.kind === 'answer' && r.leadText.startsWith('The operator answered: scope: all accounts; when: today\n'), JSON.stringify(r));
  });

  it('T4: a file answer reads as an upload, never its path', async () => {
    const s = setup();
    const pointer = join(answersDir(), s.task, 'upload.png');
    mkdirSync(join(answersDir(), s.task), { recursive: true });
    writeFileSync(pointer, 'png-bytes');
    const { text } = await ask(s, 'file', {}, { kind: 'pointer', pointer });
    const r = read(text, [s.task]);
    assert.ok(r?.kind === 'answer' && r.leadText.startsWith('The operator answered: the operator uploaded a file\n'), JSON.stringify(r));
    assert.ok(!r.leadText.includes(pointer));
  });

  it('T5: a secret answer is auth and leaks nothing', async () => {
    const s = setup();
    const { id, text } = await ask(s, 'secret', {}, { kind: 'value', value: SECRET });
    const r = read(text, [s.task]);
    assert.deepEqual(r, { kind: 'auth', requestIds: [id] });
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });

  it('T6: an oauth answer is auth', async () => {
    const s = setup();
    const { text } = await ask(s, 'oauth', { provider: 'google' }, { kind: 'value', value: 'true' });
    assert.equal(read(text, [s.task])?.kind, 'auth');
  });

  it('T7: a pending request is not an answer turn', () => {
    const s = setup();
    const id = createInputRequest(s.db, s.tenant, s.task, { kind: 'text', prompt: QUESTION, params: {} }).request.request_id;
    assert.equal(read(buildAnswerPointerText({ requestId: id, answerPointer: 'x' }), [s.task]), undefined);
  });

  it('T8: an answered request that is no longer the newest does not count', async () => {
    const s = setup();
    const { text } = await ask(s, 'text', {}, { kind: 'value', value: 'first' });
    createInputRequest(s.db, s.tenant, s.task, { kind: 'text', prompt: 'And which month?', params: {} });
    assert.equal(read(text, [s.task]), undefined);
  });

  it('T9: a task the turn does not hold does not count', async () => {
    const s = setup();
    const { text } = await ask(s, 'text', {}, { kind: 'value', value: 'x' });
    assert.equal(read(text, ['vi-000000000000']), undefined);
  });

  it('T10: a long answer is clipped to 500 chars', async () => {
    const s = setup();
    const { text } = await ask(s, 'text', {}, { kind: 'value', value: 'z'.repeat(600) });
    const r = read(text, [s.task]);
    assert.ok(r?.kind === 'answer' && r.leadText.startsWith(`The operator answered: ${'z'.repeat(500)}\n`));
  });

  it('T12: an answered request whose task has closed does not count', async () => {
    const s = setup();
    const { text } = await ask(s, 'text', {}, { kind: 'value', value: 'x' });
    s.db.prepare('UPDATE tasks SET state = ? WHERE task_id = ?').run('done', s.task);
    assert.equal(read(text, [s.task]), undefined);
  });

  it('T13: an answered request whose task waits again does not count', async () => {
    const s = setup();
    const { text } = await ask(s, 'text', {}, { kind: 'value', value: 'x' });
    s.db.prepare('UPDATE tasks SET state = ? WHERE task_id = ?').run('awaiting_input', s.task);
    assert.equal(read(text, [s.task]), undefined);
  });

  it('T11: text with no pointer sentence is not an answer turn', () => {
    const s = setup();
    assert.equal(read('Continue the task from where it paused', [s.task]), undefined);
  });
});
