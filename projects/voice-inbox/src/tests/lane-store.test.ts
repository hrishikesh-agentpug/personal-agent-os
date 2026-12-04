/**
 * Lane resource-name and concurrency-cap tests: `laneResource` mints the exact
 * dispatch resource `pwa-0_5-th3`, and `laneConcurrency` resolves the per-lane
 * running cap (lane knob, thread analog, default 10).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { laneConcurrency, laneResource } from '../channel-engine-lanes.js';

function withEnv<K extends string>(name: K, value: string | undefined, fn: () => void): void {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

describe('lane resource grammar + running cap', () => {
  it('laneResource mints the dispatch resource name', () => {
    assert.equal(laneResource('0_5', 3), 'pwa-0_5-th3');
    assert.equal(laneResource('-100_0', 12), 'pwa--100_0-th12');
  });

  it('laneConcurrency: lane knob wins, then the thread analog, then 10', () => {
    withEnv('PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING', '4', () => {
      withEnv('PA_MAX_RUNNING_THREADS_PER_TOPIC', '2', () => {
        assert.equal(laneConcurrency(), 4);
      });
    });
    withEnv('PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING', undefined, () => {
      withEnv('PA_MAX_RUNNING_THREADS_PER_TOPIC', '7', () => {
        assert.equal(laneConcurrency(), 7);
      });
      withEnv('PA_MAX_RUNNING_THREADS_PER_TOPIC', undefined, () => {
        assert.equal(laneConcurrency(), 10);
      });
    });
  });
});
