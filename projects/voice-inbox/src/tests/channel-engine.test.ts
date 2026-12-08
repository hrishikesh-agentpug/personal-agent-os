/**
 * Channel-engine gate tests (channel wave W2 WP-4, gate G4.2):
 *   PA_VOICE_INBOX_ENGINE='0'  ⇒ enabled() false, kick() no-op, ZERO file
 *                                access on the pwa path (asserted via a
 *                                loadPa stub counting imports — the env arm
 *                                must return before any pa resolution).
 *   channels: absent           ⇒ disabled.
 *   channels.pwa.enabled: true ⇒ enabled.
 * Plus: pa/dist resolution failure ⇒ disabled + warn, never throws.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startChannelEngine, type PaSurface } from '../channel-engine.js';

const threadStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const laneEngine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const { composeInterruptPrompt } = await import('../../../../pa/dist/src/lib/steer-compose.js');

interface Fixture {
  dir: string;
  viDir: string;
  paHomeDir: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-engine-'));
  return {
    dir,
    viDir: join(dir, 'voice-inbox'),
    paHomeDir: dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function withEnv<K extends string>(name: K, value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return fn().finally(() => {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  });
}

/** The minimal PaSurface a gate test needs — every field is present (the
 *  engine reads only what its start path touches; stubs track invocations
 *  so the disabled arms prove they touched nothing). */
function makeStubPa(overrides: {
  channels?: { pwa?: { enabled?: boolean } };
}): PaSurface {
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

describe('startChannelEngine gate (G4.2)', () => {
  it('PA_VOICE_INBOX_ENGINE=0 ⇒ enabled() false, kick() no-op, zero pa resolution + zero file access', async () => {
    const fx = makeFixture();
    try {
      let loadPaCalls = 0;
      await withEnv('PA_VOICE_INBOX_ENGINE', '0', async () => {
        const engine = await startChannelEngine({
          voiceInboxDirPath: fx.viDir,
          paHomeDir: fx.paHomeDir,
          loadPa: async () => {
            loadPaCalls += 1;
            return makeStubPa({ channels: { pwa: { enabled: true } } });
          },
          logFn: () => {},
        });
        try {
          assert.equal(engine.enabled(), false);
          engine.kick(); // must be a no-op
        } finally {
          await engine.stop();
        }
      });
      assert.equal(loadPaCalls, 0, 'the env gate must return BEFORE any pa import is resolved');
      assert.equal(
        existsSync(join(fx.viDir)),
        false,
        'a disabled engine creates nothing — zero file access on the pwa path',
      );
      assert.equal(existsSync(join(fx.viDir, 'lanes')), false);
    } finally {
      fx.cleanup();
    }
  });

  it('absent channels: block ⇒ disabled (the upgrade-safe default)', async () => {
    const fx = makeFixture();
    try {
      let loadPaCalls = 0;
      await withEnv('PA_VOICE_INBOX_ENGINE', undefined, async () => {
        const engine = await startChannelEngine({
          voiceInboxDirPath: fx.viDir,
          paHomeDir: fx.paHomeDir,
          loadPa: async () => {
            loadPaCalls += 1;
            return makeStubPa({ channels: undefined });
          },
          logFn: () => {},
        });
        try {
          assert.equal(engine.enabled(), false);
        } finally {
          await engine.stop();
        }
      });
      assert.equal(loadPaCalls, 1, 'the config arm resolves the surface then gates on it');
      assert.equal(existsSync(join(fx.viDir, 'lanes')), false);
    } finally {
      fx.cleanup();
    }
  });

  it('channels.pwa.enabled: true ⇒ enabled, and kick() drives the bound drain', async () => {
    const fx = makeFixture();
    try {
      const drained: string[] = [];
      mkdirSync(fx.viDir, { recursive: true });
      const pwaQueue = join(fx.viDir, 'route-queue-pwa.jsonl');
      writeFileSync(pwaQueue, '', 'utf8');
      const pa = makeStubPa({ channels: { pwa: { enabled: true } } });
      pa.createRouteQueueDrain = () => async (queuePath?: string) => {
        drained.push(queuePath ?? '<default>');
        return 0;
      };
      await withEnv('PA_VOICE_INBOX_ENGINE', undefined, async () => {
        const engine = await startChannelEngine({
          voiceInboxDirPath: fx.viDir,
          paHomeDir: fx.paHomeDir,
          pwaQueuePath: pwaQueue,
          kickMinIntervalMs: 0,
          sweepMs: 3_600_000, // keep the sweep inert for the assert window
          loadPa: async () => pa,
          logFn: () => {},
          // No voice_inbox config in the scratch PA_HOME — the engine
          // tolerates an absent inboxTopic (no lane gets slotPriority).
          configPath: join(fx.paHomeDir, 'nonexistent-config.yaml'),
        });
        try {
          assert.equal(engine.enabled(), true);
          engine.kick();
          // The scheduled kick fires after the (zero) cadence delay.
          await new Promise((r) => setTimeout(r, 40));
          assert.ok(drained.length >= 1, `expected ≥1 drain kick, got ${drained.length}`);
          assert.equal(drained[0], pwaQueue, 'the drain is bound on the pwa file');
          assert.equal(engine.runningCount(), 0);
        } finally {
          await engine.stop();
        }
      });
      assert.equal(existsSync(join(fx.viDir, 'lanes')), false, 'the engine never creates the legacy lanes dir');
    } finally {
      fx.cleanup();
    }
  });

  it('pa/dist resolution failure ⇒ disabled + warn, never throws', async () => {
    const fx = makeFixture();
    try {
      const warnings: string[] = [];
      await withEnv('PA_VOICE_INBOX_ENGINE', undefined, async () => {
        const engine = await startChannelEngine({
          voiceInboxDirPath: fx.viDir,
          paHomeDir: fx.paHomeDir,
          loadPa: async () => {
            throw new Error("Cannot find module 'pa/dist/src/config.js'");
          },
          logFn: (level, msg) => warnings.push(`${level}:${msg}`),
        });
        try {
          assert.equal(engine.enabled(), false);
        } finally {
          await engine.stop();
        }
      });
      assert.ok(warnings.some((w) => w.startsWith('warn:') && w.includes('could not be resolved')), `expected the resolution warn, got ${warnings.join('|')}`);
    } finally {
      fx.cleanup();
    }
  });
});
