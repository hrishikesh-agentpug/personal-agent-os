/**
 * The drain's steer ask (routing-brain-owns-dispatch SPEC §0.7, WP-D): unit
 * matrix for `resolveSteerAuto` over injected seams. All I/O is injected —
 * config, classifier, facts, in-flight view — and the shadow line is read
 * back from a temp PA_HOME through the config block's `shadow_path`.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveSteerAuto, type SteerResolveDeps } from '../src/lib/model-router/steer-resolve.js';
import type { RouteQueueEntry } from '../src/lib/route-queue-drain.js';
import type { SessionFacts, InflightRunView } from '../src/lib/model-router/needs-classifier.js';
import type { ClassifiedTurn } from '../src/lib/model-router/needs-classifier.js';

let dir: string;
let savedPaHome: string | undefined;
let shadowPath: string;

const FACTS: SessionFacts = {
  capture_exists: true,
  session_worker: 'claude',
  in_flight: true,
  completion_mismatch: false,
  retry_count: 0,
};

function entry(over: Partial<RouteQueueEntry> = {}): RouteQueueEntry {
  return {
    q_id: 'q-auto',
    ts: new Date().toISOString(),
    task_id: 'vi-abcdef012345',
    tenant_id: 't',
    chat_id: 0,
    thread_id: 5,
    text: 'actually change the deadline to Friday',
    ref_id: 's-aaaaaaaaaaaa',
    kind: 'steer',
    steer_mode: 'auto',
    steer_conversation: 'vi-abcdef012345',
    ...over,
  };
}

function needsWith(steerWait?: 'steer' | 'wait'): ClassifiedTurn {
  return { tier: 'standard', score: 3, confidence: 0.9, ...(steerWait ? { steerWait } : {}) };
}

interface Harness extends SteerResolveDeps {
  asks: Array<Record<string, unknown>>;
  verdict: 'steer' | 'wait' | 'invalid' | 'fail';
}

function harness(opts: {
  /** `null` = the config block is ABSENT (loadConfig returns no model_router). */
  config?: Record<string, unknown> | null;
  facts?: SessionFacts | undefined;
  views?: InflightRunView[];
  verdict: 'steer' | 'wait' | 'invalid' | 'fail';
}): Harness {
  const asks: Array<Record<string, unknown>> = [];
  const config = opts.config === null ? undefined : {
    shadow_path: shadowPath,
    ...(opts.config ?? {}),
  };
  const classify = (async (input: { caps: { state_max_chars: number } }) => {
    asks.push(input as unknown as Record<string, unknown>);
    if (opts.verdict === 'fail') return { decline: 'timeout' as const };
    if (opts.verdict === 'invalid') {
      return {
        needs: {
          ...needsWith(undefined),
          // an out-of-vocabulary steer answer is not representable on
          // ClassifiedTurn — the lenient parse already degraded it to
          // undefined; 'invalid' here means NO steerWait at all.
        },
      };
    }
    return { needs: needsWith(opts.verdict) };
  }) as unknown as SteerResolveDeps['classifyFn'];
  return {
    asks,
    verdict: opts.verdict,
    loadPaConfigFn: (async () => ({ model_router: config as never })) as SteerResolveDeps['loadPaConfigFn'],
    classifyFn: classify,
    // D4: never read the ambient PA_HOME's ledger unless a test says so.
    readProgressFn: () => [],
    readFactsFn: (async () => (opts.facts === undefined ? undefined : { ...opts.facts })) as SteerResolveDeps['readFactsFn'],
    ...(opts.views !== undefined
      ? {
          readInflightFn: (async () => opts.views!.map((v) => ({ ...v }))) as SteerResolveDeps['readInflightFn'],
        }
      : {}),
  };
}

async function shadowLines(): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await readFile(shadowPath, 'utf8');
    return raw.split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-steer-resolve-'));
  savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  shadowPath = join(dir, 'model-router-shadow.jsonl');
});

afterEach(async () => {
  if (savedPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = savedPaHome;
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('resolveSteerAuto (the drain ask, SPEC §0.7)', () => {
  it('P3: a throwing progress reader degrades to no progress', async () => {
    const h = harness({ facts: FACTS, views: [{ id: 't-1', title: 'running work', status: 'running' }], verdict: 'steer' });
    h.readProgressFn = () => { throw new Error('boom'); };
    const v = await resolveSteerAuto(entry(), h);
    assert.equal(v, 'interrupt', 'the verdict still resolves');
    assert.equal(h.asks.length, 1);
    assert.equal('progressLog' in h.asks[0]!, false, 'no progressLog key reaches the classifier');
    const lines = await shadowLines();
    assert.equal('progressLines' in lines[0]!, false, 'no progressLines on the shadow line');
  });

  it('config block ABSENT ⇒ undefined, NO ask, NO shadow line', async () => {
    const h = harness({ config: null, facts: FACTS, verdict: 'steer' });
    const v = await resolveSteerAuto(entry(), h);
    assert.equal(v, undefined);
    assert.equal(h.asks.length, 0, 'the brain is never consulted');
    assert.deepEqual(await shadowLines(), [], 'no shadow line when off');
  });

  it('facts undefined ⇒ undefined (honest degrade, no ask, no shadow line)', async () => {
    const h = harness({ facts: undefined, verdict: 'steer' });
    assert.equal(await resolveSteerAuto(entry(), h), undefined);
    assert.equal(h.asks.length, 0);
    assert.deepEqual(await shadowLines(), []);
  });

  it('a block present ⇒ asks + records + the steer answer applies', async () => {
    const h = harness({ facts: FACTS, views: [{ id: 't-1', title: 'running work', status: 'running' }], verdict: 'steer' });
    const v = await resolveSteerAuto(entry(), h);
    assert.equal(v, 'interrupt', 'the answer applies');
    assert.equal(h.asks.length, 1);
    const lines = await shadowLines();
    assert.equal(lines.length, 1, 'one shadow line per ask, always');
    const rec = lines[0];
    assert.equal(rec['reason'], 'pwa-steer-auto');
    assert.equal(rec['topicKey'], 'vi-abcdef012345');
    assert.deepEqual(rec['steerWait'], { inflight: true, decision: 'steer' }, 'the steer answer accrues for the flip review');
    assert.equal(rec['tier'], 'standard');
  });

  it('block present ⇒ wait settles queue; a failed ask returns undefined (the drain floors)', async () => {
    const wait = harness({ facts: FACTS, views: [], verdict: 'wait' });
    assert.equal(await resolveSteerAuto(entry(), wait), 'queue');
    assert.ok((await shadowLines())[0]['reason'] === 'pwa-steer-auto');

    const failed = harness({ facts: FACTS, views: [], verdict: 'fail' });
    assert.equal(await resolveSteerAuto(entry(), failed), undefined, 'no verdict — steer_by stays ABSENT');
    const rec = (await shadowLines()).at(-1) as Record<string, unknown>;
    assert.equal(rec['reason'], 'pwa-steer-auto-degraded', 'the fail-open line records the degrade');
    assert.deepEqual(rec['steerWait'], { inflight: false }, 'no decision on a failed ask; no view was offered');
  });

  it('an answerless ask (no steerWait) settles queue, never interrupt', async () => {
    const h = harness({ facts: FACTS, views: [], verdict: 'invalid' });
    assert.equal(await resolveSteerAuto(entry(), h), 'queue');
  });

  it('currentInflight views ride the ask capped at 3 (INFLIGHT_VIEW_MAX)', async () => {
    const five: InflightRunView[] = [
      { id: 't-1', title: 'a', status: 'running' },
      { id: 't-2', title: 'b', status: 'running' },
      { id: 't-3', title: 'c', status: 'running' },
      { id: 't-4', title: 'd', status: 'running' },
      { id: 't-5', title: 'e', status: 'running' },
    ];
    const h = harness({ facts: FACTS, views: five, verdict: 'wait' });
    await resolveSteerAuto(entry(), h);
    assert.equal(h.asks.length, 1);
    const inflight = (h.asks[0] as unknown as { currentInflight?: InflightRunView[] })['currentInflight'];
    assert.ok(Array.isArray(inflight), 'the ask carries the in-flight view');
    assert.equal(inflight!.length, 3, 'capped at 3');
    assert.deepEqual(inflight!.map((v) => v.id), ['t-1', 't-2', 't-3'], 'newest first, tail dropped');
  });

  it('no views ⇒ no steer_wait question input; the ask still runs and settles queue', async () => {
    const h = harness({ facts: FACTS, views: [], verdict: 'steer' });
    await resolveSteerAuto(entry(), h);
    const inflight = (h.asks[0] as unknown as { currentInflight?: InflightRunView[] })['currentInflight'];
    assert.equal(inflight, undefined, 'an empty view is omitted from the ask input');
  });

  it('the seams receive the ENTRY (the default provider derives key + conversationId from it)', async () => {
    const seen: Array<Partial<RouteQueueEntry>> = [];
    const h = harness({ facts: FACTS, views: [], verdict: 'wait' });
    h.readFactsFn = async (e) => { seen.push(e); return { ...FACTS }; };
    h.readInflightFn = async (e) => { seen.push(e); return []; };
    await resolveSteerAuto(entry({ steer_conversation: 'vi-abcdef012345', chat_id: 0, thread_id: 5 }), h);
    assert.equal(seen.length, 2, 'both seams consulted once each');
    assert.equal(seen[0]['steer_conversation'], 'vi-abcdef012345');
  });
});
