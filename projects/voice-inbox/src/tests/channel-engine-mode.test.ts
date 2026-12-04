/**
 * scheduleTick drop-branch regression pin (D16b verify Finding 1, 2026-10-03):
 * a kick landing while a tick is in flight must re-arm, never fall to the
 * sweep. Placed here by dispatch — the engine harness in channel-engine.test.ts
 * was outside that fix's file ownership.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startChannelEngine, type PaSurface } from '../channel-engine.js';

const threadStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const laneEngine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const { composeInterruptPrompt } = await import('../../../../pa/dist/src/lib/steer-compose.js');

// --- scheduleTick drop-branch regression pin ---------------------------------

function makeFixture(): { dir: string; viDir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-schedtick-'));
  return {
    dir,
    viDir: join(dir, 'voice-inbox'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function withEnv(name: 'PA_VOICE_INBOX_ENGINE', value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return fn().finally(() => {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  });
}

/** Same minimal PaSurface the channel-engine gate tests stub — every field
 *  the start path touches, no behavior. */
function makeStubPa(overrides: { channels?: { pwa?: { enabled?: boolean } } }): PaSurface {
  const stub: PaSurface = {
    loadConfig: async () => ({ channels: overrides.channels, topic_defaults: {} }),
    resolveChannels: (block) => ({
      pwa: { enabled: (block as { pwa?: { enabled?: boolean } } | undefined)?.pwa?.enabled ?? false },
    }),
    drainRouteQueue: async () => 0,
    createRouteQueueDrain: () => async () => 0,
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
    threadStore,
    laneEngine,
    pwaLanes,
    composeInterruptPrompt,
  };
  return stub;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('scheduleTick drop branch (D16b verify Finding 1 pin)', () => {
  it('ST1: a kick landing while a tick is in flight re-arms — tick 2 runs, the work is not lost to the sweep', async () => {
    const fx = makeFixture();
    try {
      mkdirSync(fx.viDir, { recursive: true });
      const drained: string[] = [];
      let releaseDrain: (() => void) | undefined;
      let firstDrainEntered!: () => void;
      const firstDrain = new Promise<void>((res) => { firstDrainEntered = res; });
      const pa = makeStubPa({ channels: { pwa: { enabled: true } } });
      pa.createRouteQueueDrain = () => async (queuePath?: string) => {
        drained.push(queuePath ?? '<default>');
        if (drained.length === 1) {
          // Park tick 1 inside the drain — tickInFlight is now set for as
          // long as we hold the gate (deterministic, no wall-clock racing).
          await new Promise<void>((res) => { releaseDrain = res; firstDrainEntered(); });
        }
        return 0;
      };
      await withEnv('PA_VOICE_INBOX_ENGINE', undefined, async () => {
        const engine = await startChannelEngine({
          voiceInboxDirPath: fx.viDir,
          paHomeDir: fx.dir,
          kickMinIntervalMs: 0,
          sweepMs: 3_600_000, // the sweep stays inert — a lost kick cannot be rescued by it
          loadPa: async () => pa,
          logFn: () => {},
          configPath: join(fx.dir, 'nonexistent-config.yaml'),
        });
        try {
          assert.equal(engine.enabled(), true);
          // Every engine timer is unref'd — without a ref'd handle the event
          // loop empties while we wait on firstDrain and node kills the run
          // ("Promise resolution is still pending"). Keep the loop alive for
          // the engine's 0 ms timers to fire.
          const keepAlive = setInterval(() => {}, 50);
          try {
            engine.kick(); // kick 1 → tick 1 parks in the gated drain
            await firstDrain;
            engine.kick(); // kick 2 lands while tick 1 is in flight → the drop branch
            await sleep(50); // let kick 2's timer (delay 0) fire into that branch
            releaseDrain?.(); // tick 1 completes
            // With the re-arm, the dropped kick schedules tick 2 and the drain
            // is called again; without it the engine goes quiet until the
            // (1 h) sweep. Generous bound — the retry timer itself is 0 ms.
            const deadline = Date.now() + 5000;
            while (drained.length < 2 && Date.now() < deadline) await sleep(20);
            assert.ok(drained.length >= 2, `expected the re-armed kick to drain again, got ${drained.length} drains`);
            assert.equal(drained[1], drained[0], 'the re-armed tick drives the same bound drain');
          } finally {
            clearInterval(keepAlive);
          }
        } finally {
          await engine.stop();
          threadStore._resetThreadStoreConfigForTest();
        }
      });
    } finally {
      fx.cleanup();
    }
  });
});
