import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { repoRootFromModule } from '../src/lib/git-root.js';
import {
  STEER_OUTCOMES,
  steerOutcomeFor,
  taskSteerArgs,
  recordConversationOps,
  type ConversationRecordOp,
} from '../src/lib/conversation-events.js';
import { batchHeader, composeVoiceBatch, composeInterruptPrompt } from '../src/lib/steer-compose.js';

/** B12 CE4 helper: regex-extract the array literal after
 *  `export const STEER_OUTCOMES = ` from the voice-inbox contracts source, so
 *  the pin is on the SHIPPED literal and not on a hand-copied array. */
const V1_LITERAL_RE = /export const STEER_OUTCOMES = (\[[^\]]*\]) as const;/;

async function contractsSteerOutcomesLiteral(): Promise<unknown> {
  const repoRoot = await repoRootFromModule(__filename);
  const src = await readFile(join(repoRoot, 'projects', 'voice-inbox', 'src', 'contracts.ts'), 'utf8');
  const m = src.match(V1_LITERAL_RE);
  assert.ok(m, 'STEER_OUTCOMES literal not found in projects/voice-inbox/src/contracts.ts');
  return JSON.parse((m as RegExpMatchArray)[1].replace(/'/g, '"'));
}

describe('conversation-events (phase B B12) — steer outcome mapping (spec §2.4)', () => {
  it('CE1: every realizer result maps to the recorded word, in both modes and on both channels', () => {
    // interrupted-* -> redirected, in BOTH modes
    assert.equal(steerOutcomeFor('interrupted-thread', 'interrupt', 'telegram'), 'redirected');
    assert.equal(steerOutcomeFor('interrupted-thread', 'queue', 'telegram'), 'redirected');
    assert.equal(steerOutcomeFor('interrupted-dispatch', 'interrupt', 'telegram'), 'redirected');
    assert.equal(steerOutcomeFor('interrupted-dispatch', 'queue', 'telegram'), 'redirected');
    // queued-into-thread/lane -> queued-instead under interrupt, queued under queue
    assert.equal(steerOutcomeFor('queued-into-thread', 'interrupt', 'telegram'), 'queued-instead');
    assert.equal(steerOutcomeFor('queued-into-thread', 'queue', 'telegram'), 'queued');
    assert.equal(steerOutcomeFor('queued-into-lane', 'interrupt', 'telegram'), 'queued-instead');
    assert.equal(steerOutcomeFor('queued-into-lane', 'queue', 'telegram'), 'queued');
    // folded-before-start -> queued in BOTH modes
    assert.equal(steerOutcomeFor('folded-before-start', 'interrupt', 'telegram'), 'queued');
    assert.equal(steerOutcomeFor('folded-before-start', 'queue', 'telegram'), 'queued');
    // woke-terminal-thread -> started in BOTH modes
    assert.equal(steerOutcomeFor('woke-terminal-thread', 'interrupt', 'telegram'), 'started');
    assert.equal(steerOutcomeFor('woke-terminal-thread', 'queue', 'telegram'), 'started');
    // queued-into-topic: pwa always started, telegram follows the mode
    assert.equal(steerOutcomeFor('queued-into-topic', 'interrupt', 'pwa'), 'started');
    assert.equal(steerOutcomeFor('queued-into-topic', 'queue', 'pwa'), 'started');
    assert.equal(steerOutcomeFor('queued-into-topic', 'interrupt', 'telegram'), 'queued-instead');
    assert.equal(steerOutcomeFor('queued-into-topic', 'queue', 'telegram'), 'queued');
    // anything else -> no record at all
    assert.equal(steerOutcomeFor('dropped-non-pwa', 'interrupt', 'pwa'), undefined);
    assert.equal(steerOutcomeFor('not-yet', 'queue', 'telegram'), undefined);
    assert.equal(steerOutcomeFor(undefined, 'queue', 'telegram'), undefined);
  });

  it('CE2: taskSteerArgs drops malformed ids, dedupes redirects, and refuses an invalid task id', () => {
    assert.deepEqual(
      taskSteerArgs({
        op: 'outcome',
        taskId: 'vi-000000000002',
        outcome: 'redirected',
        redirected: ['vi-000000000001', 'bad', 'vi-000000000002'],
      }),
      ['outcome', '--task', 'vi-000000000002', '--outcome', 'redirected', '--redirected', 'vi-000000000001'],
    );
    assert.deepEqual(
      taskSteerArgs({ op: 'turn', taskIds: ['vi-000000000001', 'vi-000000000002'], turnId: 'turn-1' }),
      ['turn', '--task', 'vi-000000000001', '--task', 'vi-000000000002', '--turn-id', 'turn-1'],
    );
    assert.equal(taskSteerArgs({ op: 'turn', taskIds: ['x'], turnId: 'turn-1' }), undefined);
    assert.deepEqual(
      taskSteerArgs({ op: 'land', taskIds: ['vi-000000000001', 'vi-000000000001', 'x'] }),
      ['land', '--task', 'vi-000000000001'],
    );
    // AI-475: a non-empty claimedAt rides after the --task pairs; absent or
    // empty leaves the argv byte-identical to the legacy form.
    assert.deepEqual(
      taskSteerArgs({
        op: 'land',
        taskIds: ['vi-000000000001', 'vi-000000000002'],
        claimedAt: '2026-10-18T00:07:41.123456+00:00',
      }),
      ['land', '--task', 'vi-000000000001', '--task', 'vi-000000000002',
        '--claimed-at', '2026-10-18T00:07:41.123456+00:00'],
    );
    assert.deepEqual(
      taskSteerArgs({ op: 'land', taskIds: ['vi-000000000001'], claimedAt: '' }),
      ['land', '--task', 'vi-000000000001'],
    );
    assert.equal(taskSteerArgs({ op: 'outcome', taskId: 'x', outcome: 'redirected' }), undefined);
  });

  it('CE3: recordConversationOps serializes the ops on one chain, and never rejects', async () => {
    const script = join('/r', 'projects', 'voice-inbox', 'scripts', 'task_steer.py');
    const seen: Array<[string, string[]]> = [];
    const spy = async (s: string, args: string[]): Promise<number> => {
      await new Promise((r) => setTimeout(r, 50));
      seen.push([s, args]);
      return 0;
    };
    const op1: ConversationRecordOp = { op: 'outcome', taskId: 'vi-000000000001', outcome: 'queued' };
    const op2: ConversationRecordOp = { op: 'land', taskIds: ['vi-000000000002'] };
    await recordConversationOps([op1, op2], { runFn: spy, repoRoot: '/r' });
    assert.deepEqual(seen, [
      [script, ['outcome', '--task', 'vi-000000000001', '--outcome', 'queued']],
      [script, ['land', '--task', 'vi-000000000002']],
    ]);

    // A SECOND call must queue BEHIND the first: nothing of it has run yet.
    const second = recordConversationOps([{ op: 'land', taskIds: ['vi-000000000003'] }], { runFn: spy, repoRoot: '/r' });
    assert.equal(seen.length, 2, 'the second call started before the first finished (not serialized)');
    await second;
    assert.equal(seen.length, 3);
    assert.deepEqual(seen[2], [script, ['land', '--task', 'vi-000000000003']]);

    // A runFn that throws must not reject the returned promise (fire-and-forget).
    await recordConversationOps([{ op: 'land', taskIds: ['vi-000000000004'] }], {
      runFn: async () => { throw new Error('boom'); },
      repoRoot: '/r',
    });
  });

  it('CE4: STEER_OUTCOMES is a byte-twin of the voice-inbox contracts literal', async () => {
    assert.deepEqual(await contractsSteerOutcomesLiteral(), [...STEER_OUTCOMES]);
  });
});

describe('steer-compose (phase B B12) — the ONE batch header and prompt composer', () => {
  it('CE5: batch header, voice batch and interrupt prompt render exactly', () => {
    assert.equal(batchHeader(2), '[Batched: 2 messages, in the order they were sent]');
    assert.equal(composeVoiceBatch(['a', 'b']), '[Batched: 2 messages, in the order they were sent]\n\na\n\nb');
    assert.equal(composeVoiceBatch(['a']), 'a');
    assert.equal(
      composeInterruptPrompt({ runningText: 'r', drained: ['q'], steerText: 's', interruptPrefix: 'P ' }),
      'r\n\nq\n\nP s',
    );
  });
});
