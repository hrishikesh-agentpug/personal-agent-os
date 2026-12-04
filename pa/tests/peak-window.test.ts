// lib/peak-window.ts (moved out of routing-policy.test.ts in unified routing
// brain phase E): the scheduler re-export compat surface and window resolution.

import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PEAK_WINDOW_UTC, isPeakWindow, resolvePeakWindowUtc } from '../src/lib/peak-window.js';

describe('lib/peak-window move (compat + resolution)', () => {
  it('scheduler re-export matches the lib module', async () => {
    const sched = await import('../src/scheduler.js');
    assert.equal(sched.isPeakWindow, isPeakWindow);
    assert.deepEqual(sched.DEFAULT_PEAK_WINDOW_UTC, DEFAULT_PEAK_WINDOW_UTC);
  });
  it('resolvePeakWindowUtc merges partial overrides onto the default', () => {
    assert.deepEqual(resolvePeakWindowUtc(undefined), DEFAULT_PEAK_WINDOW_UTC);
    assert.deepEqual(
      resolvePeakWindowUtc({ start_hour: 5 }),
      { days: DEFAULT_PEAK_WINDOW_UTC.days, start_hour: 5, end_hour: 10 },
    );
  });
});
