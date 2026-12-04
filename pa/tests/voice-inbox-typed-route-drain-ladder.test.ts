import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createVoiceInboxTypedRouteDrain,
  typedRouteAttemptDeadlineMs,
  typedRouteHoldMaxMs,
} from '../src/lib/voice-inbox-typed-route-drain.js';
import type { VoiceInboxRoutingFileConfig } from '../src/lib/voice-inbox-routing-config.js';
import type { TypedRouteOutcome } from '../src/lib/voice-inbox-typed-route-action.js';

// Phase C (C-D6) deadline/hold derivation, kept by phase E; DL3/DL4 now pin
// that neither the live brain nor the no-brain floor ever injects.

const LIVE_JUDGE = {
  inboxTopic: '0_0',
  keywordTopics: {},
  pwaBrain: 'live',
  judgeFallback: { timeoutMs: 90000 },
} as unknown as VoiceInboxRoutingFileConfig;
const PLAIN = { keywordTopics: {} } as VoiceInboxRoutingFileConfig;
const LIVE_NO_JUDGE = { inboxTopic: '0_0', keywordTopics: {}, pwaBrain: 'live' } as unknown as VoiceInboxRoutingFileConfig;

const never = (): Promise<TypedRouteOutcome> => new Promise(() => {});

describe('typed-route drain deadline and hold (phase C, kept by phase E)', () => {
  it('DL1: the attempt deadline stretches only for a live brain with the judge on', () => {
    // INT-3 re-land: the base deadline is DERIVED and rose 60,000 → 150,000
    // with the widened kill timeout (WORKER_SCRIPT_TIMEOUT_MS 120 s,
    // Windows 12b0218/d666a7e); the judge stretch (+90,000 + 10,000 slack)
    // is unchanged arithmetic.
    assert.deepEqual(
      [PLAIN, LIVE_JUDGE, LIVE_NO_JUDGE].map(typedRouteAttemptDeadlineMs),
      [150000, 250000, 150000],
    );
  });

  it('DL2: the hold cap follows the deadline', () => {
    // Same INT-3 re-land: the hold derives (max(120,000 floor,
    // deadline + 30,000)), so each value below moved with DL1.
    assert.deepEqual(
      [PLAIN, LIVE_JUDGE, LIVE_NO_JUDGE].map(typedRouteHoldMaxMs),
      [180000, 280000, 180000],
    );
  });

  it('DL3: a live brain intake starts an attempt and holds', () => {
    let calls = 0;
    const drain = createVoiceInboxTypedRouteDrain({
      readConfigFn: () => LIVE_NO_JUDGE,
      routeTaskFn: () => {
        calls += 1;
        return never();
      },
      setTimeoutFn: () => ({}),
      clearTimeoutFn: () => {},
    });
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    assert.equal(calls, 1);
  });

  it('DL4 (phase E): with no brain and no typed-routing block the gate still starts an attempt — never inject', () => {
    let calls = 0;
    const drain = createVoiceInboxTypedRouteDrain({
      readConfigFn: () => ({ inboxTopic: '0_0', keywordTopics: {} }) as VoiceInboxRoutingFileConfig,
      routeTaskFn: () => {
        calls += 1;
        return never();
      },
      setTimeoutFn: () => ({}),
      clearTimeoutFn: () => {},
    });
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    assert.equal(calls, 1);
  });

  it('DL5: the recorded attempt deadline is the judge-stretched one', () => {
    const recorded: number[] = [];
    const drain = createVoiceInboxTypedRouteDrain({
      readConfigFn: () => LIVE_JUDGE,
      routeTaskFn: never,
      setTimeoutFn: (_fn, ms) => {
        recorded.push(ms);
        return {};
      },
      clearTimeoutFn: () => {},
    });
    drain.gate('vi-0123456789ab', 'received');
    // INT-3 re-land: 150,000 base + 90,000 judge + 10,000 slack.
    assert.deepEqual(recorded, [250000]);
  });

  it('DL6: the stretched hold does not expire mid-judge', () => {
    let t = 1_000_000;
    const drain = createVoiceInboxTypedRouteDrain({
      nowFn: () => t,
      readConfigFn: () => LIVE_JUDGE,
      routeTaskFn: never,
      setTimeoutFn: () => ({}),
      clearTimeoutFn: () => {},
    });
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    t += 130000;
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
  });
});
