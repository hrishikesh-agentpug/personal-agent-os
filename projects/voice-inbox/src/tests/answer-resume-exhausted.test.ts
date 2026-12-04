/**
 * Try-again wave (2026-11-08): the steer text for an answered EXHAUSTED ask.
 *
 * Root cause of the junk close (vi-22695fb1155f): the steer said only "Answer
 * for <id> is at <file> — read it ... Continue the task", so a worker that read
 * "Try again" from the file reported it as the result. The steer now carries an
 * instruction note naming the choice as an instruction (and, for Try again, the
 * signal the executor reads to re-dispatch on a different model). The notes are
 * verbatim twins of pa's close-resume.ts constants (this module stays pa-free).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  answerAndResume,
  ANSWER_NOW_NOTE,
  EXHAUSTED_ANSWER_NOW_LABEL,
  EXHAUSTED_TRY_AGAIN_LABEL,
  TRY_AGAIN_NOTE,
} from '../answer-resume.js';
import { createInputRequest, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import {
  CLOSE_RESUME_ANSWER_NOW_NOTE,
  CLOSE_RESUME_EXHAUSTED_OPTIONS,
  CLOSE_RESUME_TRY_AGAIN_NOTE,
} from '../../../../pa/dist/src/lib/lane-engine/close-resume.js';

function setup(options: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'vi-answer-resume-exhausted-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const tenant = upsertTenant(db, { telegramUserId: 42, telegramChatId: -1001234567890, displayName: 'Op' });
  const task = createTask(db, tenant.tenant_id, { source: 'text', requestText: 'find the code word' });
  transitionTask(db, tenant.tenant_id, task.task_id, 'routed', {
    eventKind: 'task.routed', routedTo: '-1001234567890_2002', routingReason: 'test',
  });
  transitionTask(db, tenant.tenant_id, task.task_id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'starting' } });
  const ask = createInputRequest(db, tenant.tenant_id, task.task_id, { kind: 'choice', prompt: 'Which?', params: { options } });
  const queue = join(dir, 'route-queue.jsonl');
  const run = async (value: string): Promise<string> => {
    await answerAndResume(db, tenant.tenant_id, task.task_id, ask.request.request_id, { kind: 'value', value }, {
      routeQueuePath: queue, answersDir: join(dir, 'answers'),
    });
    const lines = readFileSync(queue, 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(lines.length, 1);
    return (JSON.parse(lines[0]!) as { text: string }).text;
  };
  return { run, cleanup: () => { try { db.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); } };
}

describe('answerAndResume — exhausted-ask answers carry an instruction note', () => {
  it('the twins are byte-equal to pa-core (drift guard)', () => {
    assert.equal(TRY_AGAIN_NOTE, CLOSE_RESUME_TRY_AGAIN_NOTE);
    assert.equal(ANSWER_NOW_NOTE, CLOSE_RESUME_ANSWER_NOW_NOTE);
    assert.deepEqual([EXHAUSTED_TRY_AGAIN_LABEL, EXHAUSTED_ANSWER_NOW_LABEL], [...CLOSE_RESUME_EXHAUSTED_OPTIONS]);
  });

  it('"Try again" steer text carries the Try-again note, never as the result', async () => {
    const fx = setup([...CLOSE_RESUME_EXHAUSTED_OPTIONS]);
    try {
      const text = await fx.run('Try again');
      assert.ok(text.includes(CLOSE_RESUME_TRY_AGAIN_NOTE));
      assert.ok(!text.includes(CLOSE_RESUME_ANSWER_NOW_NOTE));
      assert.ok(text.includes('Continue the task from where it paused'));
    } finally { fx.cleanup(); }
  });

  it('"Answer with what you have" steer text carries the answer-now note only', async () => {
    const fx = setup([...CLOSE_RESUME_EXHAUSTED_OPTIONS]);
    try {
      const text = await fx.run('Answer with what you have');
      assert.ok(text.includes(CLOSE_RESUME_ANSWER_NOW_NOTE));
      assert.ok(!text.includes(CLOSE_RESUME_TRY_AGAIN_NOTE));
    } finally { fx.cleanup(); }
  });

  it('an ordinary choice ask is untouched, even when the answer text equals a label', async () => {
    const fx = setup(['Try again', 'Stop']);
    try {
      const text = await fx.run('Try again');
      assert.ok(!text.includes(CLOSE_RESUME_TRY_AGAIN_NOTE));
      assert.ok(!text.includes(CLOSE_RESUME_ANSWER_NOW_NOTE));
    } finally { fx.cleanup(); }
  });
});
