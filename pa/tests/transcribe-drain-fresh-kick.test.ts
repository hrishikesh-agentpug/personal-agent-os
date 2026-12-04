import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  createVoiceInboxTranscribeDrain,
  type VoiceInboxTranscribeDrainOptions,
} from '../src/lib/voice-inbox-transcribe-drain.js';

// AF-11 (audit-fix wave): a kick that follows NEW work (the voice-inbox
// channel engine's append-driven tick) must be able to scan at once even
// inside the scan interval, through kick({ bypassScanThrottle: true }).
// Every other gate still applies (slot cap) and the scan re-arms
// the interval. `baseOpts`/`flush` are copied from
// voice-inbox-transcribe-drain.test.ts. The option is reached through the
// widened cast of brief rule 8 until AF-12 wires a caller.

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

interface TimerEntry {
  fn: () => void;
  ms: number;
}

function baseOpts(overrides: Partial<VoiceInboxTranscribeDrainOptions> = {}): {
  opts: VoiceInboxTranscribeDrainOptions;
  clockRef: { clock: number };
  timers: TimerEntry[];
} {
  const clockRef = { clock: Date.now() };
  const timers: TimerEntry[] = [];
  const opts: VoiceInboxTranscribeDrainOptions = {
    nowFn: () => clockRef.clock,
    scanMinIntervalMs: 0,
    attemptDeadlineMs: 1_000,
    setTimeoutFn: (fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeoutFn: () => {},
    readMarkersFn: () => ({ count: 0, newestMs: undefined }),
    ...overrides,
  };
  return { opts, clockRef, timers };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

/** Rule-8 widened cast: the bypass option does not exist on kick() yet. */
function bypassKick(drain: { kick: () => number }): number {
  return (drain.kick as (opts?: { bypassScanThrottle?: boolean }) => number)({
    bypassScanThrottle: true,
  });
}

describe('transcribe drain fresh kick (AF-11)', () => {
  it('FK1: a kick that follows new work scans at once', async () => {
    const { opts, clockRef } = baseOpts({ scanMinIntervalMs: 5_000 });
    let candidates: { task_id: string; tenant_id: string; created_at: string }[] = [];
    let selectorCalls = 0;
    const started: string[] = [];
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      selectCandidatesFn: () => {
        selectorCalls += 1;
        return candidates;
      },
      transcribeTaskFn: async (c) => {
        started.push(c.task_id);
        return new Promise(() => {});
      },
    });
    // An empty scan arms the interval.
    assert.equal(drain.kick(), 0);
    assert.equal(selectorCalls, 1);
    // New work arrives 1 s into the interval; the bypassing kick scans now.
    candidates = [
      { task_id: 'vi-aaaaaaaaaaaa', tenant_id: 't-42', created_at: new Date().toISOString() },
    ];
    clockRef.clock += 1_000;
    assert.equal(bypassKick(drain), 1);
    await flush();
    assert.equal(selectorCalls, 2);
    assert.deepEqual(started, ['vi-aaaaaaaaaaaa']);
    // The bypass re-armed the interval: a plain kick 1 s later stays throttled.
    clockRef.clock += 1_000;
    assert.equal(drain.kick(), 0);
    assert.equal(selectorCalls, 2);
  });

  it('FK2: a plain kick inside the interval stays throttled (unchanged)', () => {
    const { opts, clockRef } = baseOpts({ scanMinIntervalMs: 5_000 });
    let selectorCalls = 0;
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      selectCandidatesFn: () => {
        selectorCalls += 1;
        return [];
      },
    });
    assert.equal(drain.kick(), 0);
    assert.equal(selectorCalls, 1);
    clockRef.clock += 1_000;
    assert.equal(drain.kick(), 0);
    assert.equal(selectorCalls, 1, 'a plain kick inside the interval must not scan');
  });

  it('FK4: the bypass does not bypass the slot cap', async () => {
    const { opts, clockRef } = baseOpts({ scanMinIntervalMs: 5_000, maxConcurrent: 1 });
    const candidates = [
      { task_id: 'vi-aaaaaaaaaaaa', tenant_id: 't-42', created_at: new Date().toISOString() },
    ];
    const started: string[] = [];
    let selectorCalls = 0;
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      selectCandidatesFn: () => {
        selectorCalls += 1;
        return candidates;
      },
      transcribeTaskFn: async (c) => {
        started.push(c.task_id);
        return new Promise(() => {});
      },
    });
    assert.equal(drain.kick(), 1);
    assert.equal(drain.inFlightCount(), 1);
    clockRef.clock += 1_000;
    assert.equal(bypassKick(drain), 0, 'a full pool stays full even for a bypassing kick');
    await flush();
    assert.equal(drain.inFlightCount(), 1);
    assert.deepEqual(started, ['vi-aaaaaaaaaaaa'], 'the bypass must not start a second attempt');
  });
});
