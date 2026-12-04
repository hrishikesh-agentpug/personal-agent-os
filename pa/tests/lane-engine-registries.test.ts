import './test-env-guard.js';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_AUTO_RESUMES_PER_CHAIN,
  THREAD_RESULT_EXCERPT_CHARS,
  TOPIC_THREAD_MAX_ATTEMPTS,
  THREAD_PARK_LADDER_MINUTES,
  THREAD_PARK_VALVE,
  LANE_PUMP_FAILURE_WARN_AT,
  renderUpstreamResults,
  inFlightThreadExecutions,
  isThreadExecutionInFlight,
  cancelledDispatchTokens,
  signalThreadInterrupt,
  _setThreadInterruptHookForTest,
  _resetThreadInterruptsForTest,
  getLaneActivityPumpIntervalMs,
  _setActivityPumpIntervalForTest,
  getLanePumpTouchFn,
  _setPumpTouchFnForTest,
} from '../src/lib/lane-engine/executor.js';

// Unified routing brain phase D, WP-D7 (spec §4.9): the executor's shared
// registries, constants and seams.

afterEach(() => {
  _resetThreadInterruptsForTest();
  _setThreadInterruptHookForTest(undefined);
});

describe('executor registries', () => {
  it('R1: constants carry the pinned values', () => {
    assert.equal(MAX_AUTO_RESUMES_PER_CHAIN, 5);
    assert.equal(THREAD_RESULT_EXCERPT_CHARS, 400);
    assert.equal(TOPIC_THREAD_MAX_ATTEMPTS, 2);
    assert.deepEqual([...THREAD_PARK_LADDER_MINUTES], [5, 15, 30, 60]);
    assert.equal(THREAD_PARK_VALVE, 6);
    assert.equal(LANE_PUMP_FAILURE_WARN_AT, 5);
  });

  it('R2: signalThreadInterrupt records the dispatch token and fires the hook; reset empties the set (WP1 2026-11-24: the resource-keyed map became per-dispatch tokens)', () => {
    const seen: Array<[string, number]> = [];
    _setThreadInterruptHookForTest((resource, runSeq) => seen.push([resource, runSeq]));
    signalThreadInterrupt('r', 3);
    assert.deepEqual([...cancelledDispatchTokens], ['r#3'], 'the token is exactly resource#runSeq');
    assert.deepEqual(seen, [['r', 3]]);
    _resetThreadInterruptsForTest();
    assert.equal(cancelledDispatchTokens.size, 0);
  });

  it('R3: isThreadExecutionInFlight reads the per-record counter', () => {
    assert.equal(isThreadExecutionInFlight('k', 't-1'), false);
    inFlightThreadExecutions.set('k/t-1', 1);
    try {
      assert.equal(isThreadExecutionInFlight('k', 't-1'), true);
    } finally {
      inFlightThreadExecutions.delete('k/t-1');
    }
    assert.equal(isThreadExecutionInFlight('k', 't-1'), false);
  });

  it('R4: pump interval and touch fn round-trip through the test seams', () => {
    const origMs = getLaneActivityPumpIntervalMs();
    const origFn = getLanePumpTouchFn();
    try {
      _setActivityPumpIntervalForTest(1234);
      assert.equal(getLaneActivityPumpIntervalMs(), 1234);
      const fn = async () => {};
      _setPumpTouchFnForTest(fn);
      assert.equal(getLanePumpTouchFn(), fn);
    } finally {
      _setActivityPumpIntervalForTest(origMs);
      _setPumpTouchFnForTest(origFn);
    }
  });

  it('R5: renderUpstreamResults clamps results and renders nothing for no deps', () => {
    assert.equal(renderUpstreamResults([]), '');
    const out = renderUpstreamResults([
      { id: 't-1', title: 'a', status: 'done', lastResult: 'x'.repeat(500) },
      { id: 't-2', title: 'b', status: 'failed' },
    ]);
    assert.equal(
      out,
      '## Upstream results\nt-1 — a (done): ' + 'x'.repeat(400) + '\nt-2 — b (failed): (no result recorded)'
    );
  });
});
