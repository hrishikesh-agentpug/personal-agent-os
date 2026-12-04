/**
 * WP2 gate 3 (2026-11-24) — the wake arm's settled `resource` must name the
 * thread actually woken (no `woke t-20` + `resource: pwa-0_0-th24` split;
 * incident 2026-11-24 00:07 UTC, vi-8d4bc6e282ea: the answer resumed t-20 but
 * the settle line still named the conversation-level resource of the ASKING
 * record th24, so the drain's bookkeeping pointed at the wrong record).
 *
 * Can-fail: pre-fix the settled resource is the stale conversation-level
 * `state.workerResource` (`pwa-0_0-th24`) even though the wake delivered to
 * t-20 — the first test is RED until pwa-thread-steer.ts names
 * `pwa-<laneKey>-th<woke.threadN>`. The second test pins the backward-compat
 * fallback (a legacy pa without `threadN` keeps today's value) and is GREEN
 * both pre- and post-fix.
 *
 * Drives the REAL `steerIntoPwaThreads` over stub deps shaped so the WAKE arm
 * fires: the stubbed conversation resource MATCHES pa's lane-resource regex
 * (so laneKey comes from the resource branch and `steerTenant` is never
 * called — no ledger needed), and the store stub has no records, so no
 * running record exists and the queue arm's wake branch runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { steerIntoPwaThreads, type PwaThreadSteerDeps } from '../pwa-thread-steer.js';
import type { PwaRouteEntry } from '../pwa-thread-steer.js';
import { PWA_LANE_RESOURCE_RE } from '../../../../pa/dist/src/lib/voice-inbox-entries.js';

const CONV = 'vi-8d4bc6e282ea';
const CURRENT_ID = 'vi-6e367763dba8';

function makeEntry(): PwaRouteEntry {
  return {
    kind: 'steer',
    steer_mode: 'queue',
    chat_id: 0,
    thread_id: 0,
    task_id: CURRENT_ID,
    text: 'the operator answer',
    steer_conversation: CONV,
    ref_id: '',
    ts: new Date().toISOString(),
  };
}

function makeDeps(continueResult: Record<string, unknown> | undefined): PwaThreadSteerDeps {
  return {
    pa: {
      voiceInboxConversationState: (conversationId: string) =>
        conversationId === CONV
          ? { workerResource: 'pwa-0_0-th24', workerDispatchId: null, taskIds: [] }
          : { workerResource: null, workerDispatchId: null, taskIds: [] },
      voiceInboxTaskStates: () => new Map(),
      stopWorkerByResource: async () => 0,
      extractVoiceInboxTaskIds: () => [],
      PWA_LANE_RESOURCE_RE,
      STEER_PREFIX_INTERRUPT: '',
      STEER_MESSAGE_MAX: 4000,
      steerPrefixFor: () => '',
      composeInterruptPrompt: () => '',
    },
    thread: {
      laneDeps: {
        pa: {
          continueLaneConversation:
            continueResult === undefined ? undefined : async () => continueResult,
        },
        voiceInboxDir: '/tmp/wp2-vi-voice-inbox',
        paHomeDir: '/tmp/wp2-vi-pa-home',
      },
      store: {
        listThreads: async () => [],
        threadStoreConfig: () => ({ maxVoiceTaskIds: 10 }),
        claimThreadStarts: async () => [],
      },
      engine: {
        signalThreadInterrupt: () => {},
      },
      pwaLanes: {
        laneTurnTitle: () => 't',
      },
      log: () => {},
    },
  } as unknown as PwaThreadSteerDeps;
}

test('WP2-G3-a: the wake arm settles with the resource of the thread actually woken', async () => {
  const result = await steerIntoPwaThreads(makeEntry(), makeDeps({ ok: true, threadId: 't-20', mode: 'wake', threadN: 20 }));
  assert.equal(result.outcome, 'queued-into-lane');
  assert.equal(result.resource, 'pwa-0_0-th20');
});

test('WP2-G3-b: a legacy pa without threadN keeps the conversation-level resource (backward compat)', async () => {
  const result = await steerIntoPwaThreads(makeEntry(), makeDeps({ ok: true, threadId: 't-20', mode: 'wake' }));
  assert.equal(result.outcome, 'queued-into-lane');
  assert.equal(result.resource, 'pwa-0_0-th24');
});
