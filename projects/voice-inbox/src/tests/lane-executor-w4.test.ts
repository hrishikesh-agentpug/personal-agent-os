/**
 * W4 WP-2 tests (telegram-optional-channel wave, spec §WP-2, gate G2.1) —
 * lane provenance stamps + the lane-claims log:
 *
 *   a. a plain dispatch's worker env carries PA_ROUTING_DECISION:'floor' and
 *      NONE of PA_ROUTING_STEER / _BY / PLACEMENT / FAILOVERS (absence pinned
 *      via `'key' in env === false`) — the word is the brain's, from the REAL
 *      pa-core decider on a config with no model_router block (SPEC §4.5);
 *   a0. a surface WITHOUT the stamp producer emits NO PA_ROUTING_* key at all
 *      (honest absence — the retired `'ladder'` literal is gone and a
 *      fabricated word is worse than none);
 *   b. a steer-marked job's env carries PA_ROUTING_STEER:'steer' AND
 *      PA_ROUTING_STEER_BY:'operator' (the together-or-absent pin);
 *   e. one claim ⇒ exactly one lane-claims.jsonl line {ts,key,th,q_id,
 *      queued_ts,queue_delay_ms}; garbage-ts ⇒ queue_delay_ms ABSENT +
 *      queued_ts verbatim; no-ts ⇒ both keys absent;
 *   g. queue_delay_ms = claimMs − Date.parse(queued_ts) via the nowFn seam,
 *      clamped ≥ 0.
 *
 * Every dispatch case drives `prepareLaneDispatch` and then the test's own
 * fake `runWithFailover`, which captures the options the real dispatch built.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendLaneClaim,
  laneClaimRecord,
  prepareLaneDispatch,
  type LaneDispatch,
  type LaneExecutorDeps,
  type LaneExecutorPa,
} from '../lane-executor.js';
import { decideLaneDispatch } from '../../../../pa/dist/src/lib/model-router/dispatch-decision.js';
import { buildRoutingProvenanceEnv, createFailoverHopTracker } from '../../../../pa/dist/src/lib/routing-provenance.js';
import { resolveWorkerLlm, resolveWorkerEffort, resolveWorkerPinnedLlm, resolveWorkerPinnedEffort } from '../../../../pa/dist/src/lib/tunables.js';

interface Fixture {
  dir: string;
  viDir: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-w4-'));
  return { dir, viDir: join(dir, 'voice-inbox'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const noopLog = (): void => {};

/** The phase-A dispatch seam, wired with the REAL pa-core decider and the REAL
 *  single stamp producer, and a full-config loader that answers the router's
 *  "no brain" question: a config with a worker list and NO `model_router`
 *  block. Row 1 of the decision table is then "there is no brain to ask", the
 *  brain is never asked, and the honest word is `floor`.
 *
 *  The cast is deliberate: the stub returns a two-key object, while the real
 *  `loadConfig` returns the whole `PaConfig` — the field type is the real one
 *  so the seam stays assignable, the value is a fixture. */
const REAL_DECISION_SEAM = {
  loadDispatchConfig: (async () => ({ workers: [{ name: 'fake-worker' }] })) as unknown as
    typeof import('../../../../pa/dist/src/config.js').loadConfig,
  decideLaneDispatch,
  buildRoutingProvenanceEnv,
} satisfies Partial<LaneExecutorPa>;

/** The LaneExecutorPa surface stubbed end-to-end — the real dispatch path
 *  (prepareLaneDispatch) runs, so runWithFailover is where the getEnv probe
 *  lands. Nothing here touches the live system. */
function makeExecPa(over: Partial<LaneExecutorPa> = {}): LaneExecutorPa {
  return {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'fake-worker' }),
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [],
    PWA_WORKER_RULES: 'rules',
    ...over,
  };
}

function makeExecDeps(fx: Fixture, over: Partial<LaneExecutorDeps> = {}): LaneExecutorDeps {
  return {
    pa: makeExecPa(),
    voiceInboxDir: fx.viDir,
    paHomeDir: join(fx.dir, 'pa-home'),
    repoRoot: fx.dir,
    logFn: noopLog,
    ...over,
  };
}

function claimLines(viDir: string): Array<Record<string, unknown>> {
  const path = join(viDir, 'logs', 'lane-claims.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** One dispatch job for lane `key` (th 1) — the §1.5 LaneDispatch literal the
 *  thread adapter builds from a record. */
function jobFor(
  key: string,
  row: { q_id: string; ts?: string; task_ids: string[]; text: string; steer?: 'queue' | 'interrupt' | 'deadline' },
): LaneDispatch {
  return {
    key,
    th: 1,
    resource: `pwa-${key}-th1`,
    task_ids: row.task_ids,
    text: row.text,
    q_id: row.q_id,
    started_at: '2026-09-27T00:00:00.000Z',
    ...(row.ts !== undefined ? { queued_ts: row.ts } : {}),
    ...(row.steer !== undefined ? { steer: row.steer } : {}),
  };
}

/** Prepare one dispatch and hand the prompt + options to the test's own fake
 *  `runWithFailover` (the hooks and getEnv probes the cases assert on). */
async function dispatchOnce(deps: LaneExecutorDeps, job: LaneDispatch): Promise<void> {
  const { prompt, options } = await prepareLaneDispatch(job, deps, noopLog);
  await deps.pa.runWithFailover(prompt, options as never);
}

describe('W4 WP-2: PA_ROUTING_* env stamping (cases a–b)', () => {
  it('a: a plain dispatch stamps PA_ROUTING_DECISION=floor and NO steer/placement/failover keys', async () => {
    const fx = makeFixture();
    try {
      const envs: Record<string, string>[] = [];
      const pa = makeExecPa({
        ...REAL_DECISION_SEAM,
        runWithFailover: async (_prompt, options) => {
          const getEnv = options.getEnv as ((w: { name: string }) => Record<string, string>) | undefined;
          envs.push(getEnv !== undefined ? getEnv({ name: 'zclaude' }) : {});
          return { result: { output: 'ok' }, worker: 'zclaude' };
        },
      });
      const deps = makeExecDeps(fx, { pa, maxConcurrentPerLane: 1 });
      await dispatchOnce(deps, jobFor('0_5', { q_id: 'rq-plain', task_ids: ['vi-a'], text: 'a plain turn' }));

      assert.equal(envs.length, 1, 'exactly one getEnv capture for one claim');
      const env = envs[0];
      assert.equal(env.PA_ROUTING_DECISION, 'floor', 'no brain to ask ⇒ the brain word floor (never the retired ladder)');
      assert.equal(env.PA_WORKER_CLI, 'zclaude', 'the pre-existing worker-cli stamp still rides');
      for (const absent of ['PA_ROUTING_STEER', 'PA_ROUTING_STEER_BY', 'PA_ROUTING_PLACEMENT', 'PA_ROUTING_TARGET', 'PA_ROUTING_FAILOVERS', 'PA_ROUTING_EFFORT_PROJ']) {
        assert.equal(absent in env, false, `${absent} must be ABSENT on a plain lane dispatch (frozen §1.10)`);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('a1: a hop with no explicit model records the worker\'s real pinned model (never an empty provenance row)', async () => {
    const fx = makeFixture();
    try {
      const envs: Record<string, string>[] = [];
      const devin = {
        name: 'devin',
        args: ['--model', 'deepseek-pinned', '-p'],
        tunables: { model: { args: ['--model', '{value}'] } },
      };
      const pa = makeExecPa({
        ...REAL_DECISION_SEAM,
        resolveWorkerLlm,
        resolveWorkerEffort,
        resolveWorkerPinnedLlm,
        resolveWorkerPinnedEffort,
        runWithFailover: async (_prompt, options) => {
          const getEnv = options.getEnv as ((w: unknown) => Record<string, string>) | undefined;
          envs.push(getEnv !== undefined ? getEnv(devin) : {});
          return { result: { output: 'ok' }, worker: 'devin' };
        },
      });
      const deps = makeExecDeps(fx, { pa, maxConcurrentPerLane: 1 });
      await dispatchOnce(deps, jobFor('0_5', { q_id: 'rq-model', task_ids: ['vi-a1'], text: 'a plain turn' }));

      assert.equal(envs.length, 1);
      assert.equal(envs[0].PA_WORKER_CLI, 'devin');
      assert.equal(envs[0].PA_WORKER_MODEL, 'deepseek-pinned', 'the args-pinned model is what actually runs, so it is what is recorded');
      assert.equal('PA_WORKER_EFFORT' in envs[0], false, 'a worker with no effort knob records no effort');
    } finally {
      fx.cleanup();
    }
  });

  it('h1 (twin witness W-C, D12): a tunable-DEFAULT model is never stamped — provenance is pin-only', async () => {
    const fx = makeFixture();
    try {
      const envs: Record<string, string>[] = [];
      // The spec's fixture, verbatim: a model tunable with a DEFAULT and no
      // args pin, no bag, no pin anywhere. The display resolver answers
      // 'catalog-y' (that is its job); the PINNED resolver must answer
      // nothing, and lane provenance calls the pinned one (D12).
      const zclaude = {
        name: 'zclaude',
        tunables: { model: { args: ['--model', '{value}'], default: 'catalog-y' } },
      };
      const pa = makeExecPa({
        // BOTH seams, real pa functions — the twin that proves the call site,
        // not the resolver, is what changed.
        resolveWorkerLlm,
        resolveWorkerEffort,
        resolveWorkerPinnedLlm,
        resolveWorkerPinnedEffort,
        runWithFailover: async (_prompt, options) => {
          const getEnv = options.getEnv as ((w: unknown) => Record<string, string>) | undefined;
          envs.push(getEnv !== undefined ? getEnv(zclaude) : {});
          return { result: { output: 'ok' }, worker: 'zclaude' };
        },
      });
      const deps = makeExecDeps(fx, { pa, maxConcurrentPerLane: 1 });
      await dispatchOnce(deps, jobFor('0_5', { q_id: 'rq-h1pin000000', task_ids: ['vi-h1'], text: 'a plain turn' }));

      assert.equal(envs.length, 1);
      assert.equal('PA_WORKER_MODEL' in envs[0], false,
        'a tunable DEFAULT is display-only (D12): provenance records only a pin actually passed — never catalog-y');
    } finally {
      fx.cleanup();
    }
  });

  it('a0: a surface WITHOUT the stamp producer emits NO PA_ROUTING_* key (honest absence)', async () => {
    const fx = makeFixture();
    try {
      const envs: Record<string, string>[] = [];
      // No decideLaneDispatch / buildRoutingProvenanceEnv on this surface —
      // exactly the stub shape every pre-phase-A test carries.
      const pa = makeExecPa({
        runWithFailover: async (_prompt, options) => {
          const getEnv = options.getEnv as ((w: { name: string }) => Record<string, string>) | undefined;
          envs.push(getEnv !== undefined ? getEnv({ name: 'zclaude' }) : {});
          return { result: { output: 'ok' }, worker: 'zclaude' };
        },
      });
      const deps = makeExecDeps(fx, { pa, maxConcurrentPerLane: 1 });
      await dispatchOnce(deps, jobFor('0_5', { q_id: 'rq-noproducer', task_ids: ['vi-a0'], text: 'a plain turn' }));

      assert.equal(envs.length, 1);
      const env = envs[0];
      for (const key of Object.keys(env)) {
        assert.equal(key.startsWith('PA_ROUTING_'), false, `${key} must not be stamped without the producer`);
      }
      assert.equal('PA_ROUTING_DECISION' in env, false, 'no producer ⇒ no word at all, never a fabricated one');
      assert.equal(env.PA_WORKER_CLI, 'zclaude', 'the dispatch itself is unchanged — the lane still serves');
    } finally {
      fx.cleanup();
    }
  });

  it('b: a steer-marked job stamps PA_ROUTING_STEER=steer AND PA_ROUTING_STEER_BY=operator together', async () => {
    const fx = makeFixture();
    try {
      const envs: Record<string, string>[] = [];
      const pa = makeExecPa({
        ...REAL_DECISION_SEAM,
        runWithFailover: async (_prompt, options) => {
          const getEnv = options.getEnv as ((w: { name: string }) => Record<string, string>) | undefined;
          envs.push(getEnv !== undefined ? getEnv({ name: 'agy' }) : {});
          return { result: { output: 'ok' }, worker: 'agy' };
        },
      });
      const deps = makeExecDeps(fx, { pa, maxConcurrentPerLane: 1 });
      await dispatchOnce(deps, jobFor('0_5', { q_id: 'rq-steer', task_ids: ['vi-b'], text: 'a steered turn', steer: 'queue' }));

      assert.equal(envs.length, 1);
      const env = envs[0];
      assert.equal(env.PA_ROUTING_DECISION, 'floor');
      assert.equal(env.PA_ROUTING_STEER, 'steer');
      assert.equal(env.PA_ROUTING_STEER_BY, 'operator', 'STEER_BY rides ONLY alongside STEER (together-or-absent)');
      for (const absent of ['PA_ROUTING_PLACEMENT', 'PA_ROUTING_TARGET', 'PA_ROUTING_FAILOVERS', 'PA_ROUTING_EFFORT_PROJ']) {
        assert.equal(absent in env, false, `${absent} must never be stamped by the lane executor`);
      }
    } finally {
      fx.cleanup();
    }
  });
});

describe('failover attribution WP-4: hop tracker, deterministic stamp, pin-only provenance (h/h0)', () => {
  it('h: two hops — the surviving hop stamps FAILOVERS/HOP_FROM/HOP_REASON and the D10 running stamp records both hops in order', async () => {
    const fx = makeFixture();
    try {
      const envs: Record<string, string>[] = [];
      const stampCalls: Array<{
        ev: { phase: string; worker: string; dispatchId?: string };
        env: Record<string, string>;
      }> = [];
      let fakePending: () => Promise<void> = () => Promise.resolve();
      // The FAKE stamp seam (Q3): records one call per hop `starting`, in hop
      // order, with the env the hook resolved for that hop — the same env the
      // real task_telemetry.py stamp would write.
      const fakeStampSeam = ((taskIds: readonly string[], _resource: string, _topicKey: string) => {
        const chain: Array<Promise<void>> = [];
        const hook = (
          ev: { phase: string; worker: string; dispatchId?: string },
          hopEnv?: (worker: string) => Promise<Record<string, string>>,
        ): void => {
          if (ev.phase !== 'starting' || !ev.dispatchId || taskIds.length === 0) return;
          chain.push((async () => {
            const env = hopEnv ? await hopEnv(ev.worker).catch(() => ({}) as Record<string, string>) : {};
            stampCalls.push({ ev, env });
          })());
        };
        fakePending = () => Promise.all(chain).then(() => {});
        return Object.assign(hook, { pending: () => fakePending(), served: () => {} });
      }) as unknown as typeof import('../../../../pa/dist/src/lib/voice-running-stamp.js').makeVoiceRunningStampHook;

      const pa = makeExecPa({
        createFailoverHopTracker,
        makeVoiceRunningStampHook: fakeStampSeam,
        runWithFailover: async (_prompt, options) => {
          const phase = options.onDispatchPhase as
            | ((ev: { phase: string; worker: string; dispatchId?: string; at: number }) => void)
            | undefined;
          const switchFn = options.onWorkerSwitch as
            | ((p: { from: string; kind: string; classification?: string }) => Promise<void>)
            | undefined;
          const getEnv = options.getEnv as ((w: unknown) => Record<string, string>) | undefined;
          assert.ok(phase, 'the tracker seam wires onDispatchPhase');
          assert.ok(switchFn, 'the tracker seam wires onWorkerSwitch');
          // Simulate the cascade the way worker-exec reports it: agy starts,
          // dies rate-limited (server overload), zclaude takes over.
          phase({ phase: 'starting', worker: 'agy', dispatchId: 'disp-h1', at: 1 });
          await switchFn({ from: 'agy', kind: 'rate-limit', classification: 'server-overload' });
          phase({ phase: 'starting', worker: 'zclaude', dispatchId: 'disp-h2', at: 2 });
          envs.push(getEnv !== undefined ? getEnv({ name: 'zclaude' }) : {});
          return { result: { output: 'ok' }, worker: 'zclaude' };
        },
      });
      const deps = makeExecDeps(fx, { pa, maxConcurrentPerLane: 1 });
      await dispatchOnce(deps, jobFor('0_5', { q_id: 'rq-hop00000000', task_ids: ['vi-hop'], text: 'a two-hop turn' }));
      await fakePending();

      assert.equal(envs.length, 1);
      const env = envs[0];
      assert.equal(env.PA_ROUTING_FAILOVERS, '1', 'one hop started before the survivor');
      assert.equal(env.PA_ROUTING_HOP_FROM, 'agy', 'the survivor hop names the hop it took over from');
      assert.equal(env.PA_ROUTING_HOP_REASON, 'busy', 'server-overload maps to the closed busy word');
      assert.equal(env.PA_WORKER_CLI, 'zclaude');

      // The D10 stamp: two calls in hop order — hop 1 bare, hop 2 with the
      // same cascade facts the env carried.
      assert.equal(stampCalls.length, 2, 'one stamp per hop starting');
      assert.equal(stampCalls[0].ev.worker, 'agy');
      assert.equal(stampCalls[0].ev.dispatchId, 'disp-h1');
      assert.equal('PA_ROUTING_FAILOVERS' in stampCalls[0].env, false, 'hop 1 is the first hop — no cascade facts');
      assert.equal(stampCalls[1].ev.worker, 'zclaude');
      assert.equal(stampCalls[1].ev.dispatchId, 'disp-h2');
      assert.equal(stampCalls[1].env.PA_ROUTING_FAILOVERS, '1', 'the hop-2 stamp env carries the same cascade facts');
      assert.equal(stampCalls[1].env.PA_ROUTING_HOP_FROM, 'agy');
      assert.equal(stampCalls[1].env.PA_ROUTING_HOP_REASON, 'busy');
    } finally {
      fx.cleanup();
    }
  });

  it('h0: a surface WITHOUT the tracker/stamp seams wires no phase/switch hooks and stamps no hop facts', async () => {
    const fx = makeFixture();
    try {
      let seenOptions: Record<string, unknown> | undefined;
      let env: Record<string, string> = {};
      const pa = makeExecPa({
        runWithFailover: async (_prompt, options) => {
          seenOptions = options;
          const getEnv = options.getEnv as ((w: { name: string }) => Record<string, string>) | undefined;
          env = getEnv !== undefined ? getEnv({ name: 'zclaude' }) : {};
          return { result: { output: 'ok' }, worker: 'zclaude' };
        },
      });
      const deps = makeExecDeps(fx, { pa, maxConcurrentPerLane: 1 });
      await dispatchOnce(deps, jobFor('0_5', { q_id: 'rq-noseam00000', task_ids: ['vi-h0'], text: 'a plain turn' }));

      assert.ok(seenOptions, 'the dispatch ran');
      assert.equal('onDispatchPhase' in seenOptions, false, 'no tracker seam ⇒ no phase hook');
      assert.equal('onWorkerSwitch' in seenOptions, false, 'no tracker seam ⇒ no switch hook');
      assert.equal('PA_ROUTING_FAILOVERS' in env, false, 'no tracker seam ⇒ no hop facts in the env');
    } finally {
      fx.cleanup();
    }
  });
});

describe('W4 WP-2: lane-claims log (cases e, g)', () => {
  it('e: one claim appends exactly one {ts,key,th,q_id,queued_ts,queue_delay_ms} line', async () => {
    const fx = makeFixture();
    try {
      const deps = makeExecDeps(fx, { maxConcurrentPerLane: 1 });
      appendLaneClaim(jobFor('0_5', {
        q_id: 'rq-claim0000000',
        ts: '2026-09-27T00:00:00.000Z',
        task_ids: ['vi-e'],
        text: 'claim me',
      }), deps, noopLog);
      const lines = claimLines(fx.viDir);
      assert.equal(lines.length, 1, 'one claim ⇒ exactly one lane-claims.jsonl line');
      const line = lines[0];
      assert.equal(typeof line.ts, 'string');
      assert.equal(line.key, '0_5');
      assert.equal(line.th, 1);
      assert.equal(line.q_id, 'rq-claim0000000');
      assert.equal(line.queued_ts, '2026-09-27T00:00:00.000Z', 'the route-queue append ts carried through the claim');
      assert.equal(typeof line.queue_delay_ms, 'number');
      assert.ok((line.queue_delay_ms as number) >= 0);
      assert.equal('steer' in line, false, 'the claims line is the §1.9 shape — no steer field');
    } finally {
      fx.cleanup();
    }
  });

  it('e: garbage queued ts ⇒ queued_ts verbatim, queue_delay_ms ABSENT (honest unparseable)', async () => {
    const fx = makeFixture();
    try {
      const deps = makeExecDeps(fx, { maxConcurrentPerLane: 1 });
      appendLaneClaim(jobFor('0_5', {
        q_id: 'rq-garbage00000',
        ts: 'not-a-timestamp',
        task_ids: [],
        text: 'garbage ts',
      }), deps, noopLog);
      const lines = claimLines(fx.viDir);
      assert.equal(lines.length, 1);
      const line = lines[0];
      assert.equal(line.queued_ts, 'not-a-timestamp', 'the verbatim (unparseable) queued ts is recorded');
      assert.equal('queue_delay_ms' in line, false, 'an unparseable queued_ts never mints a fake delay');
    } finally {
      fx.cleanup();
    }
  });

  it('e: no queued_ts ⇒ both queued_ts and queue_delay_ms absent (laneClaimRecord seam)', () => {
    const job: LaneDispatch = {
      key: '0_9', th: 7, resource: 'pwa-0_9-th7', task_ids: [], text: 'x',
      q_id: 'rq-nots0000000', started_at: '2026-09-27T00:00:00.000Z',
    };
    const rec = laneClaimRecord(job, 1_700_000_000_000);
    assert.deepEqual(rec, {
      ts: '2023-11-14T22:13:20.000Z',
      key: '0_9',
      th: 7,
      q_id: 'rq-nots0000000',
    }, 'no queued_ts ⇒ the line carries neither queued_ts nor queue_delay_ms');
  });

  it('g: queue_delay_ms = claimMs − queued_ts via the nowFn seam, clamped ≥ 0', async () => {
    const fx = makeFixture();
    try {
      const queuedTs = '2026-09-27T00:00:00.000Z';
      const queuedMs = Date.parse(queuedTs);
      // Arm 1: claim 12 345 ms after append ⇒ queue_delay_ms === 12345.
      const deps = makeExecDeps(fx, {
        maxConcurrentPerLane: 1,
        nowFn: () => queuedMs + 12_345,
      });
      appendLaneClaim(jobFor('0_5', { q_id: 'rq-delay100000', ts: queuedTs, task_ids: [], text: 'delayed' }), deps, noopLog);
      let lines = claimLines(fx.viDir);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].queue_delay_ms, 12_345, 'claimed_at − queued_ts recorded exactly');
      assert.equal(lines[0].ts, new Date(queuedMs + 12_345).toISOString(), 'the claim ts rides the same seam');

      // Arm 2: a claim ts BEFORE the append ts clamps to 0, never negative.
      const deps2 = makeExecDeps(fx, {
        maxConcurrentPerLane: 1,
        nowFn: () => queuedMs - 5_000,
      });
      appendLaneClaim(jobFor('0_6', { q_id: 'rq-delay200000', ts: queuedTs, task_ids: [], text: 'skewed clock' }), deps2, noopLog);
      lines = claimLines(fx.viDir);
      assert.equal(lines.length, 2);
      assert.equal(lines[1].queue_delay_ms, 0, 'a clock-skewed claim clamps at 0, never negative');
    } finally {
      fx.cleanup();
    }
  });
});
