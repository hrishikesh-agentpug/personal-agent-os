/**
 * WP-2 self-heal dedup wiring proof (2026-11-03 seamless supervision): the
 * production `destinationThreadProbeFn` wired into `pa.createRouteQueueDrain`
 * inside `startChannelEngine` must implement the drain contract's rule over
 * the REAL wiring site — resolve TRUE for a fixture thread record whose
 * `voiceTaskIds` include the task with a NON-terminal status ('queued'/
 * 'running' — the carrier LANDED, independent of worker start), FALSE for a
 * terminal one (done/failed/cancelled — the thread is dead, the self-heal may
 * re-deliver), and FALSE **with a warn** when `threadStore.listThreads`
 * throws (fail-open = today's rescue append).
 *
 * Can-fail: driven through the real `startChannelEngine` over a stub pa
 * surface whose `createRouteQueueDrain` captures the opts — an unwired
 * channel-engine produces opts without `destinationThreadProbeFn` and every
 * assert below goes red (`undefined` is not a function).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startChannelEngine, type ChannelEngine, type PaSurface } from '../channel-engine.js';

const laneEngine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const { composeInterruptPrompt } = await import('../../../../pa/dist/src/lib/steer-compose.js');

type DrainRouteQueueOpts = import('../../../../pa/dist/src/lib/route-queue-drain.js').DrainRouteQueueOpts;

const TASK_ID = 'vi-0123456789ab';
const OTHER_TASK_ID = 'vi-ffffffffffff';
const DEST_KEY = '-100_5';

interface ThreadFixture {
  id: string;
  status: string;
  voiceTaskIds?: string[];
}

interface ProbeStart {
  opts: DrainRouteQueueOpts;
  warnings: string[];
  engine: ChannelEngine;
  dir: string;
}

/** Same minimal PaSurface the channel-engine gate tests stub, plus a
 *  threadStore whose `listThreads` is the fixture under test. */
function makeStubPa(listThreads: (key: string) => Promise<ThreadFixture[]>): { pa: PaSurface; warnings: string[]; captured: DrainRouteQueueOpts[] } {
  const warnings: string[] = [];
  const captured: DrainRouteQueueOpts[] = [];
  const stub: PaSurface = {
    loadConfig: async () => ({ channels: { pwa: { enabled: true } }, topic_defaults: {} }),
    resolveChannels: (block) => ({
      pwa: { enabled: (block as { pwa?: { enabled?: boolean } } | undefined)?.pwa?.enabled ?? false },
    }),
    drainRouteQueue: async () => 0,
    createRouteQueueDrain: ((opts: DrainRouteQueueOpts) => {
      captured.push(opts);
      return async () => 0;
    }) as unknown as PaSurface['createRouteQueueDrain'],
    threadStore: {
      configureThreadStore: () => {},
      listStoreKeys: async () => [],
      listThreads,
    } as unknown as PaSurface['threadStore'],
    voiceInboxRouteHoldStates: () => new Map(),
    voiceInboxConversationState: () => ({ workerResource: null, workerDispatchId: null, originTaskId: null, taskIds: [] }),
    voiceInboxTaskStates: () => new Map(),
    voiceInboxTaskRow: () => null,
    createVoiceInboxTypedRouteDrain: () => ({ gate: () => 'hold' as const, inFlightCount: () => 0 }),
    createVoiceInboxTranscribeDrain: () => ({ kick: () => 0, inFlightCount: () => 0 }),
    runWithFailover: async () => ({ result: { output: '' }, worker: 'stub' }) as never,
    listWorkerPids: async () => [],
    stopWorkerByResource: async () => 0,
    isProcessAlive: () => false,
    killProcessTree: () => {},
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    loadSecrets: async () => ({}),
    extractVoiceInboxTaskIds: () => [],
    VOICE_INBOX_ENTRY_PREFIX: '[Voice inbox task ',
    PWA_LANE_RESOURCE_RE: /^pwa-(-?\d+)_(\d+)-th(\d+)$/,
    PWA_WORKER_RULES: 'stub rules',
    STEER_PREFIX_QUEUE: 'Q ',
    STEER_PREFIX_INTERRUPT: 'I ',
    STEER_PREFIX_FOLD: 'F ',
    STEER_MESSAGE_MAX: 4000,
    steerPrefixFor: (m) => (m === 'interrupt' ? 'I ' : 'Q '),
    isPastSteerDeadline: () => true,
    voiceInboxConversationAdmission: () => new Map(),
    voiceInboxTaskConversationIds: () => new Map(),
    recordConversationOps: async () => {},
    laneEngine,
    pwaLanes,
    composeInterruptPrompt,
  };
  return { pa: stub, warnings, captured };
}

/** Start the real engine over the stub pa, capture the drain opts. */
async function startProbe(listThreads: (key: string) => Promise<ThreadFixture[]>): Promise<ProbeStart> {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-selfheal-probe-'));
  const { pa, warnings, captured } = makeStubPa(listThreads);
  const engine = await startChannelEngine({
    voiceInboxDirPath: join(dir, 'voice-inbox'),
    paHomeDir: dir,
    kickMinIntervalMs: 0,
    sweepMs: 3_600_000,
    loadPa: async () => pa,
    logFn: (level, msg) => {
      // Only the probe's own warns: engine startup logs other warns (a stub surface has no observations seam).
      if (level === 'warn' && msg.includes('destination thread probe')) warnings.push(msg);
    },
    configPath: join(dir, 'nonexistent-config.yaml'),
  });
  assert.equal(captured.length, 1, 'the engine must wire exactly one route-queue drain');
  return { opts: captured[0], warnings, engine, dir };
}

async function stopProbe(h: ProbeStart): Promise<void> {
  try {
    await h.engine.stop();
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
}

describe('channel-engine destinationThreadProbeFn wiring (WP-2 self-heal dedup)', () => {
  it('CP1: the drain opts carry the probe; a non-terminal record (running) with a matching voiceTaskIds entry resolves TRUE', async () => {
    const h = await startProbe(async () => [{ id: 'th-1', status: 'running', voiceTaskIds: [OTHER_TASK_ID, TASK_ID] }]);
    try {
      assert.equal(typeof h.opts.destinationThreadProbeFn, 'function', 'the production drain wiring must carry destinationThreadProbeFn');
      assert.equal(await h.opts.destinationThreadProbeFn!(DEST_KEY, TASK_ID), true, 'a running thread record proves delivery');
      assert.equal(h.warnings.length, 0, 'a proven delivery is a clean true');
    } finally {
      await stopProbe(h);
    }
  });

  it('CP2: queued also proves delivery; terminal statuses and non-matching/absent voiceTaskIds resolve FALSE without warns', async () => {
    const q = await startProbe(async () => [{ id: 'th-q', status: 'queued', voiceTaskIds: [TASK_ID] }]);
    try {
      assert.equal(await q.opts.destinationThreadProbeFn!(DEST_KEY, TASK_ID), true, 'queued is non-terminal — the carrier landed');
    } finally {
      await stopProbe(q);
    }
    for (const status of ['done', 'failed', 'cancelled']) {
      const t = await startProbe(async () => [{ id: 'th-t', status, voiceTaskIds: [TASK_ID] }]);
      try {
        assert.equal(await t.opts.destinationThreadProbeFn!(DEST_KEY, TASK_ID), false, `${status} is terminal — no proof of delivery`);
        assert.equal(t.warnings.length, 0, `${status} is a clean false, not a failure`);
      } finally {
        await stopProbe(t);
      }
    }
    const nm = await startProbe(async () => [{ id: 'th-n', status: 'running', voiceTaskIds: [OTHER_TASK_ID] }]);
    try {
      assert.equal(await nm.opts.destinationThreadProbeFn!(DEST_KEY, TASK_ID), false, 'a record without the task id proves nothing');
    } finally {
      await stopProbe(nm);
    }
    const noIds = await startProbe(async () => [{ id: 'th-x', status: 'running' }]);
    try {
      assert.equal(await noIds.opts.destinationThreadProbeFn!(DEST_KEY, TASK_ID), false, 'a record with no voiceTaskIds proves nothing');
    } finally {
      await stopProbe(noIds);
    }
  });

  it('CP3: a throwing threadStore.listThreads resolves FALSE with a warn (fail-open = today’s self-heal append)', async () => {
    const h = await startProbe((async () => {
      throw new Error('thread store unavailable');
    }) as (key: string) => Promise<ThreadFixture[]>);
    try {
      assert.equal(await h.opts.destinationThreadProbeFn!(DEST_KEY, TASK_ID), false, 'a throwing probe resolves false, never throws into the drain');
      assert.ok(
        h.warnings.some((w) => /destination thread probe failed/.test(w)),
        `expected a probe warn, got: ${JSON.stringify(h.warnings)}`,
      );
    } finally {
      await stopProbe(h);
    }
  });
});
