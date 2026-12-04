/**
 * Channel-engine fresh-kick tests (audit-fix wave AF-12): a tick that a
 * kick() scheduled (a route-queue append — a voice upload's own inbox entry
 * among them — or the change watcher) asks the transcribe drain to scan at
 * once (`bypassScanThrottle`); sweep ticks keep the drain's throttle.
 *
 *   EK1  a kick-driven tick asks the drain to scan at once
 *   EK2  a sweep tick keeps the throttle
 *   EK3  a new recording starts on the upload's own tick (engine + REAL drain;
 *        green requires pa AF-11's drain honouring bypassScanThrottle — at the
 *        pre-AF-11 base the plain kick stays throttled and nothing starts)
 *   DK1  the sweep interval alone keeps the drain alive, and a route-queue
 *        append between sweeps fresh-kicks it (surviving-owner pin,
 *        telegram-elimination WP-03: the vi engine tick — not the bot's poll
 *        tick — owns transcription pickup)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startChannelEngine, type PaSurface } from '../channel-engine.js';
import { appendRouteEntry, registerRouteQueueKick } from '../bridge-writer.js';
import { createVoiceInboxTranscribeDrain as realCreateVoiceInboxTranscribeDrain } from '../../../../pa/dist/src/lib/voice-inbox-transcribe-drain.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-fresh-kick-'));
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

/** Poll until fn() is true, at most timeoutMs (20 ms cadence). */
async function waitFor(fn: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(fn(), `timed out after ${timeoutMs} ms waiting for: ${what}`);
}

describe('channel-engine fresh kick (AF-12)', () => {
  it('EK1: a kick-driven tick asks the drain to scan at once', async () => {
    const fx = makeFixture();
    try {
      const recorded: boolean[] = [];
      mkdirSync(fx.viDir, { recursive: true });
      const pwaQueue = join(fx.viDir, 'route-queue-pwa.jsonl');
      writeFileSync(pwaQueue, '', 'utf8');
      const pa = makeStubPa({ channels: { pwa: { enabled: true } } });
      pa.createVoiceInboxTranscribeDrain = () => ({
        kick: (opts?: { bypassScanThrottle?: boolean }) => {
          recorded.push(opts?.bypassScanThrottle === true);
          return 0;
        },
        inFlightCount: () => 0,
      });
      await withEnv('PA_VOICE_INBOX_ENGINE', undefined, async () => {
        const engine = await startChannelEngine({
          voiceInboxDirPath: fx.viDir,
          paHomeDir: fx.paHomeDir,
          pwaQueuePath: pwaQueue,
          sweepMs: 3_600_000, // keep the sweep inert — every tick here is kick-driven
          kickMinIntervalMs: 0,
          loadPa: async () => pa,
          logFn: () => {},
          configPath: join(fx.paHomeDir, 'nonexistent-config.yaml'),
        });
        try {
          engine.kick();
          await waitFor(() => recorded.length >= 1, 2_000, 'the first kick-driven drain kick');
          assert.equal(recorded[0], true, 'a kick-driven tick must ask the drain to bypass the scan throttle');
        } finally {
          await engine.stop();
        }
      });
    } finally {
      fx.cleanup();
    }
  });

  it('EK2: a sweep tick keeps the throttle', async () => {
    const fx = makeFixture();
    try {
      const recorded: boolean[] = [];
      mkdirSync(fx.viDir, { recursive: true });
      const pwaQueue = join(fx.viDir, 'route-queue-pwa.jsonl');
      writeFileSync(pwaQueue, '', 'utf8');
      const pa = makeStubPa({ channels: { pwa: { enabled: true } } });
      pa.createVoiceInboxTranscribeDrain = () => ({
        kick: (opts?: { bypassScanThrottle?: boolean }) => {
          recorded.push(opts?.bypassScanThrottle === true);
          return 0;
        },
        inFlightCount: () => 0,
      });
      await withEnv('PA_VOICE_INBOX_ENGINE', undefined, async () => {
        const engine = await startChannelEngine({
          voiceInboxDirPath: fx.viDir,
          paHomeDir: fx.paHomeDir,
          pwaQueuePath: pwaQueue,
          sweepMs: 50,
          kickMinIntervalMs: 0,
          loadPa: async () => pa,
          logFn: () => {},
          configPath: join(fx.paHomeDir, 'nonexistent-config.yaml'),
        });
        try {
          // NO engine.kick() — the only ticks are the sweep's own.
          await waitFor(() => recorded.length >= 1, 2_000, 'the first sweep-driven drain kick');
          assert.equal(recorded[0], false, 'a sweep tick must keep the drain\'s scan throttle');
        } finally {
          await engine.stop();
        }
      });
    } finally {
      fx.cleanup();
    }
  });

  it('EK3: a new recording starts on the upload\'s own tick (engine + real drain)', async () => {
    const fx = makeFixture();
    try {
      // Fake clock for the DRAIN only — the engine keeps its own wall clock
      // (kickMinIntervalMs 0 makes the tick cadence irrelevant there).
      let clock = 0;
      let candidates: Array<{ task_id: string; tenant_id: string; created_at: string }> = [];
      let selectorCalls = 0;
      const transcribeCalls: Array<{ task_id: string; tenant_id: string }> = [];
      const timers: unknown[] = [];
      mkdirSync(fx.viDir, { recursive: true });
      const pwaQueue = join(fx.viDir, 'route-queue-pwa.jsonl');
      writeFileSync(pwaQueue, '', 'utf8');
      const pa = makeStubPa({ channels: { pwa: { enabled: true } } });
      pa.createVoiceInboxTranscribeDrain = () =>
        realCreateVoiceInboxTranscribeDrain({
          nowFn: () => clock,
          scanMinIntervalMs: 5_000,
          selectCandidatesFn: () => {
            selectorCalls += 1;
            return candidates;
          },
          readMarkersFn: () => ({ count: 0, newestMs: undefined }),
          transcribeTaskFn: async (candidate) => {
            transcribeCalls.push({ task_id: candidate.task_id, tenant_id: candidate.tenant_id });
            return { acted: true, kind: 'transcribed', markerCount: 0 };
          },
          setTimeoutFn: (fn: () => void, _ms: number) => {
            timers.push(fn);
            return {};
          },
          clearTimeoutFn: () => {},
        });
      await withEnv('PA_VOICE_INBOX_ENGINE', undefined, async () => {
        const engine = await startChannelEngine({
          voiceInboxDirPath: fx.viDir,
          paHomeDir: fx.paHomeDir,
          pwaQueuePath: pwaQueue,
          sweepMs: 3_600_000, // every tick here is kick-driven
          kickMinIntervalMs: 0,
          loadPa: async () => pa,
          logFn: () => {},
          configPath: join(fx.paHomeDir, 'nonexistent-config.yaml'),
        });
        try {
          // Kick 1: arms the drain's 5 s scan interval (no candidate yet).
          engine.kick();
          await waitFor(() => selectorCalls >= 1, 2_000, 'the first drain scan (interval arm)');
          // A new voice recording arrives, and the upload's own inbox entry kicks:
          candidates = [{ task_id: 'vi-aaaaaaaaaaaa', tenant_id: 't-42', created_at: new Date(clock).toISOString() }];
          clock += 1_000; // 1,000 ms < 5,000 ms — inside the scan interval
          engine.kick();
          // Green: the fresh kick bypassed the throttle and the candidate
          // starts at once. At the pre-AF-12 base (and with a pre-AF-11 pa
          // dist that ignores the option) the plain kick is throttled and
          // nothing starts — this wait is exactly where this test fails red.
          await waitFor(() => transcribeCalls.length >= 1, 2_000, 'transcribeTaskFn for the new candidate');
          assert.deepEqual(transcribeCalls[0], { task_id: 'vi-aaaaaaaaaaaa', tenant_id: 't-42' });
        } finally {
          await engine.stop();
        }
      });
    } finally {
      fx.cleanup();
    }
  });

  it('DK1: the sweep interval alone keeps the drain alive — a route-queue append between sweeps fresh-kicks it (surviving-owner pin)', async () => {
    const fx = makeFixture();
    try {
      const recorded: boolean[] = [];
      mkdirSync(fx.viDir, { recursive: true });
      const pwaQueue = join(fx.viDir, 'route-queue-pwa.jsonl');
      const tgQueue = join(fx.viDir, 'route-queue.jsonl');
      writeFileSync(pwaQueue, '', 'utf8');
      const pa = makeStubPa({ channels: { pwa: { enabled: true } } });
      pa.createVoiceInboxTranscribeDrain = () => ({
        kick: (opts?: { bypassScanThrottle?: boolean }) => {
          recorded.push(opts?.bypassScanThrottle === true);
          return 0;
        },
        inFlightCount: () => 0,
      });
      await withEnv('PA_VOICE_INBOX_ENGINE', undefined, async () => {
        const engine = await startChannelEngine({
          voiceInboxDirPath: fx.viDir,
          paHomeDir: fx.paHomeDir,
          pwaQueuePath: pwaQueue,
          sweepMs: 50,
          kickMinIntervalMs: 0,
          loadPa: async () => pa,
          logFn: () => {},
          configPath: join(fx.paHomeDir, 'nonexistent-config.yaml'),
        });
        try {
          // (a) NO engine.kick() and NO route-queue activity: the sweep's own
          // unconditional interval still produced at least one drain kick.
          // This is the surviving-owner pin (SPEC correction 1): the vi
          // server's engine tick alone drives transcription pickup — bot
          // retirement cannot stall voice notes or dictations.
          await waitFor(() => recorded.length >= 1, 2_000, 'the sweep-driven drain kick');

          // (b) a route-queue append between sweeps, through the REAL wake
          // path (bridge-writer fires the registered kick on every append —
          // server.ts registers exactly this): the append's tick carries
          // bypassScanThrottle so the drain scans at once.
          registerRouteQueueKick(() => engine.kick());
          await appendRouteEntry(tgQueue, {
            taskId: 'vi-bbbbbbbbbbbb',
            tenantId: 't-42',
            chatId: 0,
            threadId: 0,
            text: 'route this voice note',
          });
          await waitFor(
            () => recorded.some((flag) => flag === true),
            2_000,
            'the fresh kick with bypassScanThrottle after the route-queue append',
          );
        } finally {
          await engine.stop();
        }
      });
    } finally {
      fx.cleanup();
    }
  });
});
