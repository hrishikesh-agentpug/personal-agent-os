import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { batchHeader, composeVoiceBatch, oneTurnContract } from '../src/lib/steer-compose.js';
import { composeBatchRecoveryGoal } from '../src/lib/lane-engine/thread-store.js';
import type { ThreadRecord } from '../src/lib/lane-engine/thread-store.js';
import { extractVoiceInboxTaskIds } from '../src/lib/voice-inbox-entries.js';
import { repoRootFromModule } from '../src/lib/git-root.js';

// Annotation-comments WP-B2 (spec D7): every multi-id composer paired with a
// turn marker appends ONE contract: one answer, one task_complete call.

const A = 'vi-00000000000a';
const B = 'vi-00000000000b';
const C = 'vi-00000000000c';

const CONTRACT_AB =
  'These 2 messages are ONE turn: your answer must address EVERY one of them, in the order they were sent. ' +
  'Post progress against each task id as you work. ' +
  'When the answer is final, close the turn ONCE with ' +
  `\`task_complete.py --task ${A} --summary <the one answer> --short <its verdict> --covers ${B}\` — ` +
  'pass --covers for every message your answer addresses (or --covers-all), and --uncovered <id> for any it does not address, which then stays open for its own answer; ' +
  'the close is refused, with nothing written, while a message is neither. ' +
  `That single call also closes ${B}; ` +
  'do not run task_complete.py for them separately.';

function rec(n: number, goal: string, ids: string[]): ThreadRecord {
  const now = new Date().toISOString();
  return {
    id: `t-${n}`, n, title: 't', goal, status: 'queued', createdAt: now, updatedAt: now,
    workdir: '/w', runSeq: 0, attempts: 0, pendingInput: [], voiceTaskIds: ids,
  };
}

describe('one-turn contract (WP-B2)', () => {
  it('OT1: exact contract string for two ids; three ids list the rest', () => {
    assert.equal(oneTurnContract([A, B]), CONTRACT_AB);
    assert.match(oneTurnContract([A, B, C]), new RegExp(`also closes ${B}, ${C}; do not run`));
    // The coverage declaration is NAMED in the contract (batch-coverage
    // 2026-11-09): --covers per answered member, --uncovered to leave one open.
    assert.ok(oneTurnContract([A, B]).includes(`--covers ${B}`));
    assert.ok(oneTurnContract([A, B, C]).includes(`--covers ${B} --covers ${C}`));
    assert.ok(oneTurnContract([A, B]).includes('--uncovered <id>'));
    assert.ok(!oneTurnContract([A, B]).includes('task_telemetry.py'));
  });

  it('OT2: composeVoiceBatch over two voice-task texts ends with the contract; plain texts do not', () => {
    const t1 = `[Voice task ${A}] first`;
    const t2 = `[Voice task ${B}] second`;
    const out = composeVoiceBatch([t1, t2]);
    assert.equal(out, `${batchHeader(2)}\n\n${t1}\n\n${t2}\n\n${CONTRACT_AB}`);
    const plain = composeVoiceBatch(['one', 'two']);
    assert.equal(plain, `${batchHeader(2)}\n\none\n\ntwo`);
    assert.ok(!plain.includes('ONE turn'));
  });

  it('OT3: a single text is returned unchanged', () => {
    const t = `[Voice task ${A}] only`;
    assert.equal(composeVoiceBatch([t]), t);
  });

  it('OT4: composeBatchRecoveryGoal over two records ends with the contract after the parallel sentence', () => {
    const goal = composeBatchRecoveryGoal([rec(1, 'b', [A]), rec(2, 'e', [B])]);
    assert.ok(goal.endsWith(
      `\n\nRun independent tasks as parallel subagents; run tasks that share state in order.\n\n${CONTRACT_AB}`,
    ), goal);
    assert.ok(!goal.includes('as its own task'));
  });

  it('OT5: fewer than two distinct ids falls back to the single-task closing', () => {
    const goal = composeBatchRecoveryGoal([rec(1, 'b', [A]), rec(2, 'e', [A])]);
    assert.ok(goal.endsWith('Handle the queued task above and close it with `task_complete.py --task <id> --summary <its answer> --short <its verdict>` when its answer is final.'), goal);
    assert.ok(!goal.includes('ONE turn'));
  });

  // WP-B2FIX: steer-compose.ts is import-free (importing voice-inbox-entries
  // closed the cycle steer-compose → voice-inbox-entries → route-queue-drain
  // → steer-compose), so the task-id regex now lives INSIDE steer-compose.
  // These two tests pin that inlined twin against the shared extractor.
  const SAMPLES: { name: string; texts: string[]; ids: string[] }[] = [
    { name: 'no voice ids', texts: ['plain one', 'plain two'], ids: [] },
    { name: 'one voice id', texts: [`[Voice task ${A}] first`, 'plain two'], ids: [A] },
    { name: 'two voice ids', texts: [`[Voice task ${A}] first`, `[Voice task ${B}] second`], ids: [A, B] },
    { name: 'duplicate voice id', texts: [`[Voice task ${A}] first`, `[Voice task ${A}] again`], ids: [A] },
  ];

  /** The composed batch, built from the SHARED extractor — the expectation
   *  side of the twin-pin; the actual side is steer-compose's own twin. */
  function expectedBatch(texts: readonly string[]): string {
    const body = texts.length === 1
      ? texts[0]
      : `${batchHeader(texts.length)}\n\n${texts.join('\n\n')}`;
    const ids = extractVoiceInboxTaskIds(texts.join('\n\n'));
    return ids.length >= 2 ? `${body}\n\n${oneTurnContract(ids)}` : body;
  }

  it('OT6: composeVoiceBatch contract ids equal the shared extractor ids (inlined-regex twin-pin)', () => {
    for (const s of SAMPLES) {
      assert.deepEqual(extractVoiceInboxTaskIds(s.texts.join('\n\n')), s.ids, s.name);
      assert.equal(composeVoiceBatch(s.texts), expectedBatch(s.texts), s.name);
    }
    // The two-id sample is the one that carries the contract.
    const two = SAMPLES[2];
    assert.ok(composeVoiceBatch(two.texts).endsWith(oneTurnContract(two.ids)), 'contract ids');
  });

  it('OT7: steer-compose.ts carries no import statement (import-free, no cycle)', async () => {
    const repoRoot = await repoRootFromModule(__filename);
    const src = await readFile(join(repoRoot, 'pa', 'src', 'lib', 'steer-compose.ts'), 'utf8');
    const offenders = src.split(/\r?\n/)
      .map((text, i) => ({ line: i + 1, text }))
      .filter((l) => /^\s*import\s/.test(l.text));
    assert.deepEqual(offenders, [],
      `steer-compose.ts must stay import-free (an import closes the cycle ` +
      `steer-compose → voice-inbox-entries → route-queue-drain → steer-compose): ` +
      JSON.stringify(offenders));
  });
});
