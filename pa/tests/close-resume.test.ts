import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createThread,
  getThread,
  queueAutoRescueInput,
  queueThreadInput,
  takePendingInput,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import {
  armCloseResume,
  buildCloseResumeNudge,
  carriesRetryNote,
  AUTO_RESCUE_MAX,
  AUTO_RESCUE_NOTE,
  CLOSE_RESUME_MAX,
  CLOSE_RESUME_PROGRESS_NOTE,
  CLOSE_RESUME_TRY_AGAIN_NOTE,
} from '../src/lib/lane-engine/close-resume.js';
import * as engine from '../src/lib/lane-engine/executor.js';

// answer-completeness 2026-10-30, WP-A (spec §4 tests U1-U5).

const KEY = '-1001234567890_5001';

describe('close-resume primitive', () => {
  let home: string;
  let id: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'close-resume-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'tg'));
    _clearThreadsForTest();
    const res = await createThread(KEY, { title: 't', goal: 'g', workdir: home });
    assert.ok(res.ok);
    id = res.thread.id;
  });

  afterEach(() => {
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it('exports CLOSE_RESUME_MAX = 1 and re-exports through the executor module', () => {
    assert.equal(CLOSE_RESUME_MAX, 1);
    assert.equal(engine.armCloseResume, armCloseResume);
  });

  it('U1 first arm queues the nudge, bumps the counter, posts one progress note', async () => {
    const posted: Array<[string, string]> = [];
    const out = await armCloseResume({
      key: KEY, id, openTaskIds: ['vi-a'],
      postProgress: async (t, s) => { posted.push([t, s]); },
    });
    assert.equal(out, 'queued');
    const rec = await getThread(KEY, id);
    assert.equal(rec!.pendingInput[0], buildCloseResumeNudge(['vi-a']));
    assert.equal(rec!.closeResumes, 1);
    assert.deepEqual(posted, [['vi-a', CLOSE_RESUME_PROGRESS_NOTE]]);
  });

  it('U2 second arm after the nudge was taken auto-rescues (nudge exhausted -> bounded rescue; SPEC E1)', async () => {
    const pp = async () => {};
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }), 'queued');
    await takePendingInput(KEY, id);
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }), 'auto-rescued');
    const rec = await getThread(KEY, id);
    assert.equal(rec!.pendingInput.length, 1);
    assert.equal(rec!.closeResumes, 1);
    assert.equal(rec!.autoRescues, 1);
  });

  it('U3 a record holding a steer is skipped and the counter is unchanged', async () => {
    const q = await queueThreadInput(KEY, id, 'operator steer');
    assert.ok(q.ok);
    const out = await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: async () => {} });
    assert.equal(out, 'skipped-pending-input');
    const rec = await getThread(KEY, id);
    assert.equal(rec!.closeResumes ?? 0, 0);
    assert.deepEqual(rec!.pendingInput, ['operator steer']);
  });

  it('U4 two concurrent arms yield exactly one queued', async () => {
    const pp = async () => {};
    const outs = await Promise.all([
      armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }),
      armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }),
    ]);
    assert.equal(outs.filter((o) => o === 'queued').length, 1);
  });

  it('U5 a nudge for two ids names both and says each of them', () => {
    const n = buildCloseResumeNudge(['vi-a', 'vi-b']);
    assert.ok(n.includes('tasks vi-a, vi-b'));
    assert.ok(n.includes('each of them'));
    assert.ok(n.includes('they are already closed'));
    const one = buildCloseResumeNudge(['vi-a']);
    assert.ok(one.includes('task vi-a'));
    assert.ok(one.includes('close it with'));
    assert.ok(one.includes('it is already closed'));
  });

  it('edges: empty ids invalid, unknown record missing, never throws on progress failure', async () => {
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: [], postProgress: async () => {} }), 'invalid');
    assert.equal(await armCloseResume({ key: KEY, id: 't-999', openTaskIds: ['vi-a'], postProgress: async () => {} }), 'missing');
    const out = await armCloseResume({
      key: KEY, id, openTaskIds: ['vi-a'],
      postProgress: async () => { throw new Error('boom'); },
    });
    assert.equal(out, 'queued');
  });
});

describe('auto-rescue (bounded, 2026-11-13)', () => {
  let home: string;
  let id: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'auto-rescue-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'tg'));
    _clearThreadsForTest();
    const res = await createThread(KEY, { title: 't', goal: 'g', workdir: home });
    assert.ok(res.ok);
    id = res.thread.id;
  });

  afterEach(() => {
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it('exports AUTO_RESCUE_MAX = 2', () => {
    assert.equal(AUTO_RESCUE_MAX, 2);
  });

  it('carriesRetryNote matches the AUTO note and the operator Try-again note, rejects other text', () => {
    assert.equal(carriesRetryNote(AUTO_RESCUE_NOTE), true);
    assert.equal(carriesRetryNote(`wrap ${AUTO_RESCUE_NOTE} text`), true);
    assert.equal(carriesRetryNote(CLOSE_RESUME_TRY_AGAIN_NOTE), true);
    assert.equal(carriesRetryNote(`prefix ${CLOSE_RESUME_TRY_AGAIN_NOTE}`), true);
    assert.equal(carriesRetryNote(buildCloseResumeNudge(['vi-a'])), false);
    assert.equal(carriesRetryNote('plain operator steer'), false);
    assert.equal(carriesRetryNote(undefined), false);
    assert.equal(carriesRetryNote(''), false);
  });

  it('E1 nudge exhausted -> auto-rescued: the queued text carries a retry note, autoRescues counts, progress posted', async () => {
    const posted: Array<[string, string]> = [];
    const pp = async (t: string, s: string): Promise<void> => { posted.push([t, s]); };
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }), 'queued');
    const fresh = await getThread(KEY, id);
    assert.equal(fresh!.autoRescues, undefined, 'additive field: absent on a pre-change record');
    await takePendingInput(KEY, id);
    posted.length = 0;
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }), 'auto-rescued');
    const rec = await getThread(KEY, id);
    assert.equal(rec!.pendingInput.length, 1);
    assert.equal(carriesRetryNote(rec!.pendingInput[0]), true, 'the drained text must trigger the same hop-exclusion path as Try again');
    assert.ok((rec!.pendingInput[0] as string).includes('not from the operator'));
    assert.ok((rec!.pendingInput[0] as string).includes('task_complete.py'));
    assert.equal(rec!.autoRescues, 1);
    assert.equal(rec!.closeResumes, 1, 'the nudge counter is not spent by rescues');
    assert.deepEqual(posted, [['vi-a', CLOSE_RESUME_PROGRESS_NOTE]]);
  });

  it('E1 rescue then rescue then exhausted: cap 2, and only the fourth arm asks the operator', async () => {
    const pp = async (): Promise<void> => {};
    await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp });
    await takePendingInput(KEY, id);
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }), 'auto-rescued');
    await takePendingInput(KEY, id);
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }), 'auto-rescued');
    const rec = await getThread(KEY, id);
    assert.equal(rec!.autoRescues, 2);
    await takePendingInput(KEY, id);
    assert.equal(await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }), 'exhausted');
    const last = await getThread(KEY, id);
    assert.equal(last!.pendingInput.length, 0, 'an exhausted rescue queues nothing');
    assert.equal(last!.autoRescues, 2);
  });

  it('a rescue skipped by a draining steer propagates as exhausted (a skipped rescue never vanishes silently)', async () => {
    const pp = async (): Promise<void> => {};
    await armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp });
    await takePendingInput(KEY, id); // nudge drained; closeResumes = 1 = max
    const outs = await Promise.all([
      armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }),
      armCloseResume({ key: KEY, id, openTaskIds: ['vi-a'], postProgress: pp }),
    ]);
    // One arm wins the rescue; the other finds the rescue note already pending
    // and must still surface 'exhausted' so the operator ask fires.
    assert.equal(outs.filter((o) => o === 'auto-rescued').length, 1);
    assert.equal(outs.filter((o) => o === 'exhausted').length, 1);
  });

  it('queueAutoRescueInput vocabulary: missing / invalid, and failed attempts never count', async () => {
    assert.equal(await queueAutoRescueInput(KEY, 't-999', AUTO_RESCUE_NOTE, AUTO_RESCUE_MAX), 'missing');
    assert.equal(await queueAutoRescueInput(KEY, id, '', AUTO_RESCUE_MAX), 'invalid');
    const rec = await getThread(KEY, id);
    assert.equal(rec!.autoRescues ?? 0, 0, 'failed attempts never count');
    assert.equal(rec!.pendingInput.length, 0);
  });
});
