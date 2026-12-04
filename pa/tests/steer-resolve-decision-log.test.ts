/**
 * WP-S2 (2026-11-10): every exit of the automatic interrupt-or-queue decision
 * writes exactly ONE 'steer auto decision' log line carrying asked / outcome /
 * reason, and the function's return values are unchanged.
 */
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const HOME = mkdtempSync(join(tmpdir(), 'pa-steer-decision-log-'));
process.env.PA_HOME = HOME;

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'fs/promises';
import { flushLog } from '../src/lib/log.js';
import { resolveSteerAuto, type SteerResolveDeps } from '../src/lib/model-router/steer-resolve.js';
import type { RouteQueueEntry } from '../src/lib/route-queue-drain.js';
import type { SessionFacts, InflightRunView, ClassifiedTurn } from '../src/lib/model-router/needs-classifier.js';

const FACTS: SessionFacts = {
  capture_exists: true,
  session_worker: 'claude',
  in_flight: true,
  completion_mismatch: false,
  retry_count: 0,
};
const VIEW: InflightRunView[] = [{ id: 't-1', title: 'running work', status: 'running' }];

let n = 0;
function entry(qId: string): RouteQueueEntry {
  return {
    q_id: qId,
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
  };
}

function deps(opts: {
  config?: Record<string, unknown> | null;
  facts?: SessionFacts | undefined;
  views?: InflightRunView[];
  answer?: 'steer' | 'wait' | 'none' | 'fail';
  throwConfig?: string;
}): SteerResolveDeps {
  const config = opts.config === null ? undefined : {
    shadow_path: join(HOME, 'shadow.jsonl'),
    ...(opts.config ?? {}),
  };
  return {
    loadPaConfigFn: (async () => {
      if (opts.throwConfig) throw new Error(opts.throwConfig);
      return { model_router: config as never };
    }) as SteerResolveDeps['loadPaConfigFn'],
    classifyFn: (async () => {
      if (opts.answer === 'fail') return { decline: 'timeout' as const };
      const needs: ClassifiedTurn = { tier: 'standard', score: 3, confidence: 0.9 };
      if (opts.answer === 'steer' || opts.answer === 'wait') needs.steerWait = opts.answer;
      return { needs };
    }) as unknown as SteerResolveDeps['classifyFn'],
    readFactsFn: (async () => (opts.facts === undefined ? undefined : { ...opts.facts })) as SteerResolveDeps['readFactsFn'],
    readInflightFn: (async () => (opts.views ?? []).map((v) => ({ ...v }))) as SteerResolveDeps['readInflightFn'],
  };
}

async function rowsFor(qId: string): Promise<Array<Record<string, unknown>>> {
  await flushLog();
  let raw = '';
  try {
    raw = await readFile(join(HOME, 'app.log.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const out: Array<Record<string, unknown>> = [];
  for (const l of raw.split('\n')) {
    if (!l) continue;
    let r: Record<string, unknown>;
    try { r = JSON.parse(l) as Record<string, unknown>; } catch { continue; }
    if (r['message'] !== 'steer auto decision') continue;
    const ctx = (r['context'] ?? r['ctx'] ?? r) as Record<string, unknown>;
    const merged = { ...r, ...ctx };
    if (merged['q_id'] === qId) out.push(merged);
  }
  return out;
}

async function check(
  d: SteerResolveDeps,
  expectReturn: 'queue' | 'interrupt' | undefined,
  asked: boolean,
  outcome: string,
  reason: string,
  errorIncludes?: string,
): Promise<void> {
  const qId = `rq-s2-${++n}`;
  const v = await resolveSteerAuto(entry(qId), d);
  assert.equal(v, expectReturn, 'return value unchanged');
  const rows = await rowsFor(qId);
  assert.equal(rows.length, 1, 'exactly one decision line');
  const r = rows[0];
  assert.equal(r['task_id'], 'vi-abcdef012345');
  assert.equal(r['asked'], asked);
  assert.equal(r['outcome'], outcome);
  assert.equal(r['reason'], reason);
  if (errorIncludes !== undefined) {
    assert.ok(String(r['error']).includes(errorIncludes), 'error carries the thrown message');
  }
}

after(async () => {
  await flushLog();
  await rm(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('steer auto decision log (WP-S2)', () => {
  it('config-off: block absent', async () => {
    await check(deps({ config: null, facts: FACTS }), undefined, false, 'none', 'config-off');
  });
  it('no-facts', async () => {
    await check(deps({ facts: undefined }), undefined, false, 'none', 'no-facts');
  });
  it('ask-failed', async () => {
    await check(deps({ facts: FACTS, answer: 'fail' }), undefined, true, 'none', 'ask-failed');
  });
  it('answered-steer', async () => {
    await check(deps({ facts: FACTS, views: VIEW, answer: 'steer' }), 'interrupt', true, 'interrupt', 'answered-steer');
  });
  it('answered-wait', async () => {
    await check(deps({ facts: FACTS, views: VIEW, answer: 'wait' }), 'queue', true, 'queue', 'answered-wait');
  });
  it('no-inflight-view', async () => {
    await check(deps({ facts: FACTS, views: [], answer: 'none' }), 'queue', true, 'queue', 'no-inflight-view');
  });
  it('answer-absent', async () => {
    await check(deps({ facts: FACTS, views: VIEW, answer: 'none' }), 'queue', true, 'queue', 'answer-absent');
  });
  it('threw', async () => {
    await check(deps({ throwConfig: 'boom-s2' }), undefined, false, 'none', 'threw', 'boom-s2');
  });

  it('threw with an unprintable value: still resolves undefined, one threw row', async () => {
    const d = deps({ facts: FACTS });
    d.loadPaConfigFn = (async () => { throw Object.create(null); }) as SteerResolveDeps['loadPaConfigFn'];
    const qId = `rq-s2-${++n}`;
    const v = await resolveSteerAuto(entry(qId), d);
    assert.equal(v, undefined);
    const rows = await rowsFor(qId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]['reason'], 'threw');
  });

  it('threw: the logged error is capped at 200 characters', async () => {
    const qId = `rq-s2-${++n}`;
    assert.equal(await resolveSteerAuto(entry(qId), deps({ throwConfig: 'x'.repeat(1000) })), undefined);
    const rows = await rowsFor(qId);
    assert.equal(rows.length, 1);
    const err = String(rows[0]['error']);
    assert.ok(err.length > 0 && err.length <= 200, `error length ${err.length}`);
  });

  it('in-flight read rejecting: same return, one row, inflightReadFailed true', async () => {
    const d = deps({ facts: FACTS, answer: 'none' });
    d.readInflightFn = (async () => { throw new Error('view read down'); }) as SteerResolveDeps['readInflightFn'];
    const qId = `rq-s2-${++n}`;
    assert.equal(await resolveSteerAuto(entry(qId), d), 'queue');
    const rows = await rowsFor(qId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]['reason'], 'no-inflight-view');
    assert.equal(rows[0]['inflightReadFailed'], true);
  });
});
