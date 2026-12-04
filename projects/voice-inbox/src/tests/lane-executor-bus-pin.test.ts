/**
 * bus-unify P9: a conversation turn's worker env pins PA_BUS_ADDRESS to
 * `conv:<root>` so the worker's hooks read and send as the conversation.
 *
 *   a. operator conversation turn ⇒ PA_BUS_ADDRESS === `conv:<conversation_id>`
 *   b. member lane turn ⇒ no PA_BUS_ADDRESS key
 *   c. inbox-lane turn (no conversation_id) ⇒ no PA_BUS_ADDRESS key
 *   d. a malformed conversation_id ⇒ no PA_BUS_ADDRESS key
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  prepareLaneDispatch,
  type LaneDispatch,
  type LaneExecutorDeps,
  type LaneExecutorPa,
} from '../lane-executor.js';

const noopLog = (): void => {};
const ROOT = 'vi-0123456789ab';

async function captureEnv(key: string, conversationId: string | undefined, member: boolean, inboxTopic?: string): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-bus-pin-'));
  const viDir = join(dir, 'voice-inbox');
  // SPEC §0 test isolation: PA_HOME is a fresh mkdtemp path for the whole capture.
  const prevPaHome = process.env.PA_HOME;
  process.env.PA_HOME = join(dir, 'pa-home');
  try {
    const envs: Record<string, string>[] = [];
    const pa = {
      runWithFailover: async (_p: string, options: Record<string, unknown>) => {
        const getEnv = options.getEnv as ((w: { name: string }) => Record<string, string>) | undefined;
        envs.push(getEnv !== undefined ? getEnv({ name: 'zclaude' }) : {});
        return { result: { output: 'ok' }, worker: 'zclaude' };
      },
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
      ...(member
        ? {
            PWA_WORKER_RULES_MEMBER: 'member rules',
            isMemberLaneStoreKey: (k: string) => /\.t-\d+$/.test(k),
            memberReachEnv: () => ({ PA_VOICE_INBOX_SPACE: 'x' }),
          }
        : {}),
    } as unknown as LaneExecutorPa;
    const deps: LaneExecutorDeps = {
      pa,
      voiceInboxDir: viDir,
      paHomeDir: join(dir, 'pa-home'),
      repoRoot: dir,
      logFn: noopLog,
      maxConcurrentPerLane: 1,
      ...(inboxTopic !== undefined ? { inboxTopic } : {}),
    };
    const job: LaneDispatch = {
      key,
      th: 1,
      resource: `pwa-${key}-th1`,
      task_ids: ['vi-aaaaaaaaaaaa'],
      text: 'a turn',
      q_id: 'rq-pin',
      started_at: '2026-12-01T00:00:00.000Z',
      ...(conversationId !== undefined ? { conversation_id: conversationId } : {}),
    };
    const { prompt, options } = await prepareLaneDispatch(job, deps, noopLog);
    await pa.runWithFailover(prompt, options);
    assert.equal(envs.length, 1, 'exactly one getEnv capture for one claim');
    return envs[0];
  } finally {
    if (prevPaHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = prevPaHome;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('bus-unify P9: conversation pin', () => {
  it('a: an operator conversation turn pins PA_BUS_ADDRESS to conv:<root>', async () => {
    const env = await captureEnv('0_5', ROOT, false);
    assert.equal(env.PA_BUS_ADDRESS, `conv:${ROOT}`);
  });

  it('b: a member lane turn carries no PA_BUS_ADDRESS', async () => {
    const env = await captureEnv('0_5.t-1700000000001', ROOT, true);
    assert.equal('PA_BUS_ADDRESS' in env, false);
  });

  it('c: an inbox-lane turn (no conversation_id) carries no PA_BUS_ADDRESS', async () => {
    const env = await captureEnv('0_1', undefined, false, '0_1');
    assert.equal('PA_BUS_ADDRESS' in env, false);
  });

  it('c1: the inbox key never pins even when a conversation_id is present', async () => {
    const env = await captureEnv('0_1', ROOT, false, '0_1');
    assert.equal('PA_BUS_ADDRESS' in env, false);
  });

  it('d: a malformed conversation_id is never pinned', async () => {
    const env = await captureEnv('0_5', 'conv-evil/../x', false);
    assert.equal('PA_BUS_ADDRESS' in env, false);
  });
});
