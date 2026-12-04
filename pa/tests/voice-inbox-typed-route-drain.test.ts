import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createVoiceInboxTypedRouteDrain,
  TYPED_ROUTE_ATTEMPT_DEADLINE_MS,
  TYPED_ROUTE_CLAIM_BUSY_RETRY_MS,
  TYPED_ROUTE_CLIENT_MAX_MS,
  TYPED_ROUTE_DEADLINE_MARGIN_MS,
  TYPED_ROUTE_RETRY_MS,
} from '../src/lib/voice-inbox-typed-route-drain.js';
import { DEFAULT_TYPESAFE_TIMEOUT_MS, TYPESAFE_MAX_ATTEMPTS } from '../src/lib/typesafe-client.js';
import { WORKER_SCRIPT_TIMEOUT_MS } from '../src/lib/voice-inbox-transcribe.js';
import { flushLog } from '../src/lib/log.js';
import { createTempPaHome, cleanup } from './helpers.js';
import type { VoiceInboxRoutingFileConfig } from '../src/lib/voice-inbox-routing-config.js';
import type { TypedRouteOutcome } from '../src/lib/voice-inbox-typed-route-action.js';

// Unified routing brain phase E (spec §2.4): the gate never injects. An
// attempt that did not place is retried; past the hold cap the entry is
// dropped and the task is left to the fallback job.

const CFG: VoiceInboxRoutingFileConfig = { keywordTopics: {}, inboxTopic: '-100123_900' };

const PLACED: TypedRouteOutcome = {
  kind: 'placed',
  action: { kind: 'route', topicKey: '-100123_5', reason: 'r', basis: 'keyword' },
  scriptExit: 0,
};

interface TimerHandle {
  fire(): void;
  cleared: boolean;
  ms: number;
}

function makeTimerRecorder() {
  const timers: TimerHandle[] = [];
  const setTimeoutFn = (fn: () => void, ms: number): unknown => {
    const handle: TimerHandle = {
      cleared: false,
      ms,
      fire() {
        if (!this.cleared) fn();
      },
    };
    timers.push(handle);
    return handle;
  };
  const clearTimeoutFn = (handle: unknown): void => {
    (handle as TimerHandle).cleared = true;
  };
  return { timers, setTimeoutFn, clearTimeoutFn };
}

interface Pending {
  taskId: string;
  cancelToken: { cancelled: boolean };
  resolve: (o: TypedRouteOutcome) => void;
}

function makeAttempts() {
  const pending: Pending[] = [];
  const routeTaskFn = (taskId: string, _cfg: VoiceInboxRoutingFileConfig, cancelToken: { cancelled: boolean }) =>
    new Promise<TypedRouteOutcome>((resolve) => {
      pending.push({ taskId, cancelToken, resolve });
    });
  return { pending, routeTaskFn };
}

const flush = () => new Promise((r) => setImmediate(r));

function drainAt(clock: { t: number }, over: Parameters<typeof createVoiceInboxTypedRouteDrain>[0] = {}) {
  const timers = makeTimerRecorder();
  const a = makeAttempts();
  const drain = createVoiceInboxTypedRouteDrain({
    nowFn: () => clock.t,
    readConfigFn: () => CFG,
    routeTaskFn: a.routeTaskFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    ...over,
  });
  return { drain, timers, a };
}

describe('voice-inbox-typed-route-drain (unified routing brain phase E)', () => {
  it('DE1: a routed task with no placed attempt of this drain HOLDS (2026-10-20: the ledger word alone never drops — a routed-but-never-dispatched task\'s marker is its only queue line)', () => {
    const clock = { t: 1000 };
    const { drain, a } = drainAt(clock);
    assert.equal(drain.gate('vi-0123456789ab', 'routed'), 'hold');
    assert.equal(a.pending.length, 0);
  });

  it('DE2: a received task starts ONE attempt and holds while it is in flight', () => {
    const clock = { t: 1000 };
    const { drain, a } = drainAt(clock);
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    for (let i = 0; i < 3; i += 1) {
      clock.t += 1000;
      assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    }
    assert.equal(a.pending.length, 1);
  });

  it('DE3: a placed attempt holds until the task reads routed, then drops', async () => {
    const clock = { t: 1000 };
    const { drain, a } = drainAt(clock);
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    a.pending[0].resolve(PLACED);
    await flush();
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    assert.equal(drain.gate('vi-0123456789ab', 'routed'), 'drop');
    assert.equal(a.pending.length, 1);
  });

  it('DE4: an escalated attempt is retried after TYPED_ROUTE_RETRY_MS — the gate never injects', async () => {
    const clock = { t: 1000 };
    const { drain, a } = drainAt(clock);
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    a.pending[0].resolve({ kind: 'escalated', why: 'no-inbox-topic' });
    await flush();
    clock.t += 1000;
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    assert.equal(a.pending.length, 1, 'no retry before TYPED_ROUTE_RETRY_MS');
    clock.t += TYPED_ROUTE_RETRY_MS;
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    assert.equal(a.pending.length, 2, 'the retry started');
  });

  it('DE5: a script-failed or malformed outcome is retried the same way', async () => {
    for (const outcome of [
      { kind: 'script-failed', action: { kind: 'route', topicKey: '-100123_5', reason: 'r', basis: 'keyword' }, scriptExit: 2 },
      { kind: 'nonsense' },
    ] as unknown as TypedRouteOutcome[]) {
      const clock = { t: 1000 };
      const { drain, a } = drainAt(clock);
      drain.gate('vi-0123456789ab', 'received');
      a.pending[0].resolve(outcome);
      await flush();
      clock.t += TYPED_ROUTE_RETRY_MS;
      assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
      assert.equal(a.pending.length, 2);
    }
  });

  it('DE6: claim-busy waits TYPED_ROUTE_CLAIM_BUSY_RETRY_MS then retries', async () => {
    const clock = { t: 1000 };
    const { drain, a } = drainAt(clock);
    drain.gate('vi-0123456789ab', 'received');
    a.pending[0].resolve({ kind: 'claim-busy' });
    await flush();
    clock.t += TYPED_ROUTE_CLAIM_BUSY_RETRY_MS - 1;
    drain.gate('vi-0123456789ab', 'received');
    assert.equal(a.pending.length, 1);
    clock.t += 1;
    drain.gate('vi-0123456789ab', 'received');
    assert.equal(a.pending.length, 2);
  });

  it('DE7: the attempt deadline flips the cancel token, frees the slot and schedules a retry', () => {
    const clock = { t: 1000 };
    const { drain, timers, a } = drainAt(clock);
    drain.gate('vi-0123456789ab', 'received');
    assert.equal(timers.timers[0].ms, TYPED_ROUTE_ATTEMPT_DEADLINE_MS);
    timers.timers[0].fire();
    assert.equal(a.pending[0].cancelToken.cancelled, true);
    assert.equal(drain.inFlightCount(), 0);
    clock.t += TYPED_ROUTE_RETRY_MS;
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
    assert.equal(a.pending.length, 2);
  });

  it('DE8: past the hold cap the entry is dropped (the fallback job places the task)', async () => {
    const clock = { t: 1000 };
    const { drain, a } = drainAt(clock, { holdMaxMs: 5000 });
    drain.gate('vi-0123456789ab', 'received');
    a.pending[0].resolve({ kind: 'escalated', why: 'no-inbox-topic' });
    await flush();
    clock.t += 5000;
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'drop');
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold', 'a later sighting starts a fresh record');
  });

  it('DE9: concurrency never exceeds the maximum; extra tasks hold without starting', () => {
    const clock = { t: 1000 };
    const { drain, a } = drainAt(clock);
    for (const id of ['vi-0123456789ab', 'vi-0123456789cd', 'vi-0123456789ef']) assert.equal(drain.gate(id, 'received'), 'hold');
    assert.equal(a.pending.length, 2);
  });

  it('DE10: the retired kill switch PA_VOICE_INBOX_TYPED_ROUTING=0 is ignored', () => {
    const prev = process.env.PA_VOICE_INBOX_TYPED_ROUTING;
    process.env.PA_VOICE_INBOX_TYPED_ROUTING = '0';
    try {
      const clock = { t: 1000 };
      const { drain, a } = drainAt(clock);
      assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
      assert.equal(a.pending.length, 1);
    } finally {
      if (prev === undefined) delete process.env.PA_VOICE_INBOX_TYPED_ROUTING;
      else process.env.PA_VOICE_INBOX_TYPED_ROUTING = prev;
    }
  });

  it('DE11: gate never throws — a throwing config reader holds', () => {
    const clock = { t: 1000 };
    const { drain } = drainAt(clock, {
      readConfigFn: () => {
        throw new Error('bad yaml');
      },
    });
    assert.equal(drain.gate('vi-0123456789ab', 'received'), 'hold');
  });

  it('DE12: a routeTaskFn that throws synchronously is retried', async () => {
    const clock = { t: 1000 };
    let calls = 0;
    const { drain } = drainAt(clock, {
      routeTaskFn: () => {
        calls += 1;
        throw new Error('boom');
      },
    });
    drain.gate('vi-0123456789ab', 'received');
    await flush();
    clock.t += TYPED_ROUTE_RETRY_MS;
    drain.gate('vi-0123456789ab', 'received');
    assert.equal(calls, 2);
  });

  it("DE13 (TD-INEQ): TYPED_ROUTE_ATTEMPT_DEADLINE_MS is strictly greater than the client's worst case plus the script kill timeout", () => {
    assert.equal(TYPED_ROUTE_ATTEMPT_DEADLINE_MS > TYPED_ROUTE_CLIENT_MAX_MS + WORKER_SCRIPT_TIMEOUT_MS, true);
    assert.equal(TYPED_ROUTE_CLIENT_MAX_MS, DEFAULT_TYPESAFE_TIMEOUT_MS * TYPESAFE_MAX_ATTEMPTS);
    // INT-3 re-land (orchestrator ruling): the transcribe/route script kill
    // timeout was widened 30 s → 120 s (WORKER_SCRIPT_TIMEOUT_MS, Windows
    // 12b0218/d666a7e), and the deadline is DERIVED, so it is now
    // 8,000 + 120,000 + 22,000 = 150,000 ms. The margin invariant is pinned
    // alongside the literal so a future widening cannot silently eat the
    // slack again (the INT-2 break: the widening landed without this pin).
    assert.equal(TYPED_ROUTE_ATTEMPT_DEADLINE_MS, 150_000);
    assert.equal(
      TYPED_ROUTE_ATTEMPT_DEADLINE_MS - (TYPED_ROUTE_CLIENT_MAX_MS + WORKER_SCRIPT_TIMEOUT_MS)
      >= TYPED_ROUTE_DEADLINE_MARGIN_MS,
      true,
      'the deadline keeps at least TYPED_ROUTE_DEADLINE_MARGIN_MS above the client worst case + kill timeout',
    );
  });

  // RCA-detectors B4 (2026-10-10): escalation lines carry durationMs so a
  // slow attempt is distinguishable from an instantly-failing one. These read
  // the REAL log line the drain's escalation handler writes (temp-PA_HOME
  // app.log.jsonl after flushLog), not an injected logger.
  async function readEscalatedRows(tmpHome: string): Promise<Record<string, unknown>[]> {
    await flushLog();
    const raw = await readFile(join(tmpHome, 'app.log.jsonl'), 'utf8');
    return raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.action === 'typed-route-escalated');
  }

  it('DE14 (B4): an escalated attempt logs durationMs — the attempt’s wall time — on the real escalation line', async () => {
    const tmpHome = await createTempPaHome();
    try {
      const clock = { t: 1000 };
      const { drain, a } = drainAt(clock);
      drain.gate('vi-0123456789ab', 'received');
      clock.t = 3500;
      a.pending[0].resolve({ kind: 'escalated', why: 'no-inbox-topic' });
      await flush();
      const rows = await readEscalatedRows(tmpHome);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].why, 'no-inbox-topic');
      assert.equal(rows[0].durationMs, 2500);
    } finally {
      await cleanup(tmpHome);
    }
  });

  it('DE15 (B4): a thrown attempt logs durationMs on its typed-route-escalated line', async () => {
    const tmpHome = await createTempPaHome();
    try {
      const clock = { t: 1000 };
      let rejectAttempt!: (err: Error) => void;
      const { drain } = drainAt(clock, {
        routeTaskFn: () =>
          new Promise<TypedRouteOutcome>((_resolve, reject) => {
            rejectAttempt = reject;
          }),
      });
      drain.gate('vi-0123456789ab', 'received');
      clock.t = 2600;
      rejectAttempt(new Error('boom'));
      await flush();
      const rows = await readEscalatedRows(tmpHome);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].why, 'threw');
      assert.equal(rows[0].durationMs, 1600);
    } finally {
      await cleanup(tmpHome);
    }
  });
});
