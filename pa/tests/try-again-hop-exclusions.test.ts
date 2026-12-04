import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createThread,
  getThread,
  takePendingInput,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import {
  armCloseResume,
  observeHopEnv,
  selectRetryExclusions,
  retryExcludedHops,
  buildRetryProgressNote,
  _resetHopTraceForTest,
  CLOSE_RESUME_TRY_AGAIN_NOTE,
  CLOSE_RESUME_ANSWER_NOW_NOTE,
  AUTO_RESCUE_NOTE,
} from '../src/lib/lane-engine/close-resume.js';
import { applyHopExclusions } from '../src/lib/model-router/dispatch-hops.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';

// Try-again wave (2026-11-08): the pure pieces behind "Try again re-dispatches
// on a different model". The end-to-end proofs (real executor + real workers)
// live in voice-inbox pwa-try-again-e2e and telegram-bot try-again-e2e.

const KEY = '-1001234567890_5002';

const DEPS: ModelResolutionDeps = {
  catalog: {
    version: 1,
    generatedAt: '2026-11-08T00:00:00Z',
    workers: {
      claude: { live: ['m-a', 'm-b', 'm-c'], source: 't', probed: true, default: 'm-a' },
      zclaude: { live: ['z-a'], source: 't', probed: true, default: 'z-a' },
    },
    deprecated: {},
  },
  prefs: { model: {} } as ModelResolutionDeps['prefs'],
  runtime: null,
};

const BAG = {
  candidateOrder: ['claude', 'zclaude'],
  hops: [{ worker: 'claude', model: 'm-a' }, { worker: 'zclaude', model: 'z-a' }],
};

describe('applyHopExclusions', () => {
  it('steps to the next catalog model of the SAME worker', () => {
    const r = applyHopExclusions(BAG, [{ worker: 'claude', model: 'm-a' }], DEPS);
    assert.equal(r.changed, true);
    assert.deepEqual(r.bag.candidateOrder, ['claude', 'zclaude']);
    assert.equal(r.bag.hops[0]!.model, 'm-b');
    assert.deepEqual(r.head, { worker: 'claude', model: 'm-b' });
  });

  it('keeps stepping as more models are excluded, then falls to the next helper', () => {
    const two = applyHopExclusions(BAG, [{ worker: 'claude', model: 'm-a' }, { worker: 'claude', model: 'm-b' }], DEPS);
    assert.equal(two.bag.hops[0]!.model, 'm-c');
    const three = applyHopExclusions(
      BAG,
      [{ worker: 'claude', model: 'm-a' }, { worker: 'claude', model: 'm-b' }, { worker: 'claude', model: 'm-c' }],
      DEPS,
    );
    assert.deepEqual(three.bag.candidateOrder, ['zclaude']);
    assert.deepEqual(three.head, { worker: 'zclaude', model: 'z-a' });
  });

  it('a worker-level exclusion (no model knob) drops the worker', () => {
    const r = applyHopExclusions(BAG, [{ worker: 'claude' }], DEPS);
    assert.deepEqual(r.bag.candidateOrder, ['zclaude']);
  });

  it('with no catalog, an excluded model can only drop the worker', () => {
    const r = applyHopExclusions(BAG, [{ worker: 'claude', model: 'm-a' }], undefined);
    assert.deepEqual(r.bag.candidateOrder, ['zclaude']);
  });

  it('every hop excluded keeps the ORIGINAL bag and says so (a lane never dies on this)', () => {
    const r = applyHopExclusions(BAG, [{ worker: 'claude' }, { worker: 'zclaude' }], DEPS);
    assert.equal(r.exhaustedAll, true);
    assert.equal(r.changed, false);
    assert.deepEqual(r.bag, BAG);
  });

  it('no exclusions is the identity', () => {
    const r = applyHopExclusions(BAG, [], DEPS);
    assert.equal(r.changed, false);
    assert.equal(r.bag, BAG);
  });
});

describe('selectRetryExclusions', () => {
  const sibling = { id: 't-1', voiceTaskIds: ['vi-aaaaaaaaaaaa'], excludedHops: [{ worker: 'claude', model: 'm-a' }] };
  const unrelated = { id: 't-9', voiceTaskIds: ['vi-bbbbbbbbbbbb'], excludedHops: [{ worker: 'zclaude', model: 'z-a' }] };

  it('nothing is excluded without the note', () => {
    const rec = { id: 't-2', goal: 'plain', voiceTaskIds: ['vi-aaaaaaaaaaaa'], excludedHops: undefined };
    assert.deepEqual(selectRetryExclusions(rec, 'resumed', 'a nudge', [sibling]), []);
    assert.deepEqual(selectRetryExclusions(rec, 'resumed', CLOSE_RESUME_ANSWER_NOW_NOTE, [sibling]), []);
  });

  it('the note in the drained text excludes the record\'s own AND its siblings\' hops (same-voice-task only)', () => {
    const rec = { id: 't-2', goal: 'plain', voiceTaskIds: ['vi-aaaaaaaaaaaa'], excludedHops: [{ worker: 'claude', model: 'm-b' }] };
    assert.deepEqual(
      selectRetryExclusions(rec, 'resumed', `x ${CLOSE_RESUME_TRY_AGAIN_NOTE} y`, [sibling, unrelated]),
      [{ worker: 'claude', model: 'm-a' }, { worker: 'claude', model: 'm-b' }],
    );
  });

  it('the note in the GOAL (a fresh record) excludes siblings only, on every dispatch of the record', () => {
    const rec = { id: 't-2', goal: `go ${CLOSE_RESUME_TRY_AGAIN_NOTE}`, voiceTaskIds: ['vi-aaaaaaaaaaaa'], excludedHops: [{ worker: 'claude', model: 'm-b' }] };
    assert.deepEqual(selectRetryExclusions(rec, 'fresh', '', [sibling]), [{ worker: 'claude', model: 'm-a' }]);
    assert.deepEqual(selectRetryExclusions(rec, 'resumed', 'the nudge turn', [sibling]), [{ worker: 'claude', model: 'm-a' }],
      'its own nudge turn stays on the model the retry moved to');
  });

  it('the AUTO_RESCUE_NOTE in the drained text fires exactly the same exclusions as the operator note (auto-rescue E2)', () => {
    const rec = { id: 't-2', goal: 'plain', voiceTaskIds: ['vi-aaaaaaaaaaaa'], excludedHops: [{ worker: 'claude', model: 'm-b' }] };
    assert.deepEqual(
      selectRetryExclusions(rec, 'resumed', `x ${AUTO_RESCUE_NOTE} y`, [sibling, unrelated]),
      [{ worker: 'claude', model: 'm-a' }, { worker: 'claude', model: 'm-b' }],
    );
    assert.deepEqual(selectRetryExclusions(rec, 'fresh', AUTO_RESCUE_NOTE, [sibling]), [],
      'fresh mode with the note only in the drained text excludes nothing (same shape as the operator note)');
    const goalRec = { id: 't-2', goal: `go ${AUTO_RESCUE_NOTE}`, voiceTaskIds: ['vi-aaaaaaaaaaaa'], excludedHops: undefined };
    assert.deepEqual(selectRetryExclusions(goalRec, 'fresh', '', [sibling]), [{ worker: 'claude', model: 'm-a' }],
      'the note in the GOAL behaves like the operator note in the GOAL');
  });
});

describe('buildRetryProgressNote', () => {
  it('names the model, or the helper when it has no model knob', () => {
    assert.equal(buildRetryProgressNote({ worker: 'claude', model: 'm-b' }), 'Trying again on a different model: m-b.');
    assert.equal(buildRetryProgressNote({ worker: 'devin' }), 'Trying again with a different helper: devin.');
  });
});

describe('served-hop trace + armCloseResume', () => {
  let home: string;
  let id: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'try-again-hops-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'tg'));
    _clearThreadsForTest();
    _resetHopTraceForTest();
    const res = await createThread(KEY, { title: 't', goal: 'g', workdir: home, voiceTaskIds: ['vi-aaaaaaaaaaaa'] });
    assert.ok(res.ok);
    id = res.thread.id;
  });

  afterEach(() => {
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    rmSync(home, { recursive: true, force: true });
  });

  it('records the observed hop on queued AND exhausted, deduped; nothing when the trace saw no run', async () => {
    const wrapped = observeHopEnv(KEY, id, (w: { name: string }) => ({ PA_WORKER_CLI: w.name, PA_WORKER_MODEL: 'm-a' }));
    assert.ok(wrapped);
    wrapped!({ name: 'claude' });
    const noop = async (): Promise<void> => {};
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: ['vi-aaaaaaaaaaaa'], postProgress: noop, servedWorker: 'claude' }), 'queued');
    assert.deepEqual((await getThread(KEY, id))?.excludedHops, [{ worker: 'claude', model: 'm-a' }]);
    await takePendingInput(KEY, id); // the executor drained the nudge
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: ['vi-aaaaaaaaaaaa'], postProgress: noop, servedWorker: 'claude' }), 'auto-rescued');
    assert.deepEqual((await getThread(KEY, id))?.excludedHops, [{ worker: 'claude', model: 'm-a' }], 'dedup; the served hop is recorded on auto-rescued too');
    // A worker the trace never saw (e.g. after a restart) records nothing — never a guess.
    await armCloseResume({ key: KEY, id, openTaskIds: ['vi-aaaaaaaaaaaa'], postProgress: noop, servedWorker: 'agy' });
    assert.equal((await getThread(KEY, id))?.excludedHops?.length, 1);
  });

  it('a hop with no PA_WORKER_MODEL is recorded as a whole-worker exclusion', async () => {
    const wrapped = observeHopEnv(KEY, id, (w: { name: string }) => ({ PA_WORKER_CLI: w.name }));
    wrapped!({ name: 'devin' });
    await armCloseResume({ key: KEY, id, openTaskIds: ['vi-aaaaaaaaaaaa'], postProgress: async () => {}, servedWorker: 'devin' });
    assert.deepEqual((await getThread(KEY, id))?.excludedHops, [{ worker: 'devin' }]);
  });

  it('retryExcludedHops reads the lane store: a sibling record\'s hops reach a fresh record carrying the note', async () => {
    const wrapped = observeHopEnv(KEY, id, (w: { name: string }) => ({ PA_WORKER_MODEL: 'm-a', PA_WORKER_CLI: w.name }));
    wrapped!({ name: 'claude' });
    await armCloseResume({ key: KEY, id, openTaskIds: ['vi-aaaaaaaaaaaa'], postProgress: async () => {}, servedWorker: 'claude' });
    const second = await createThread(KEY, { title: 't2', goal: `g ${CLOSE_RESUME_TRY_AGAIN_NOTE}`, workdir: home, voiceTaskIds: ['vi-aaaaaaaaaaaa'] });
    assert.ok(second.ok);
    const out = await retryExcludedHops(KEY, second.thread, 'fresh', '');
    assert.deepEqual(out, [{ worker: 'claude', model: 'm-a' }]);
  });

  it('retryExcludedHops fires on the AUTO_RESCUE_NOTE as the drained text (auto-rescue E2)', async () => {
    const wrapped = observeHopEnv(KEY, id, (w: { name: string }) => ({ PA_WORKER_MODEL: 'm-a', PA_WORKER_CLI: w.name }));
    wrapped!({ name: 'claude' });
    await armCloseResume({ key: KEY, id, openTaskIds: ['vi-aaaaaaaaaaaa'], postProgress: async () => {}, servedWorker: 'claude' });
    await takePendingInput(KEY, id); // the executor drained the nudge; the rescue re-dispatch drains the AUTO note
    const rec = await getThread(KEY, id);
    assert.ok(rec);
    const out = await retryExcludedHops(KEY, rec, 'resumed', `note ${AUTO_RESCUE_NOTE}`);
    assert.deepEqual(out, [{ worker: 'claude', model: 'm-a' }], 'the record\'s own excluded hop is applied in resumed mode');
  });
});
