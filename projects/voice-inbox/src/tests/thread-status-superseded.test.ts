/**
 * A failure is SUPERSEDED (no longer drives the chip) once a strictly later
 * task in the same thread is done or live (incl. a WAITING member). Later
 * cancelled/failed tasks do not supersede. failed_unresolved stays the full
 * unretried count (Retry affordance + cache key).
 * Live incident: thread vi-4fb97cfcee27 showed Failed after later turns succeeded.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deriveThreadStatus, type ThreadStatusTask } from '../thread-status.js';
import type { TaskState } from '../ledger.js';

const NOW = new Date('2026-10-19T12:00:00.000Z');
const at = (hhmm: string): string => `2026-10-19T${hhmm}:00.000Z`;

function task(id: string, state: TaskState, created: string, extra: Partial<ThreadStatusTask> = {}): ThreadStatusTask {
  return {
    task_id: id,
    state,
    created_at: created,
    updated_at: created,
    retried_by: null,
    failure_code: null,
    completed_at: null,
    ...extra,
  };
}

const fourFailed = (): ThreadStatusTask[] => [
  task('t-1', 'failed', at('04:00')),
  task('t-2', 'failed', at('05:00')),
  task('t-3', 'failed', at('05:30')),
  task('t-4', 'failed', at('06:21')),
];

describe('failure superseded by later done/live work', () => {
  it('four failed then a later done -> not failed; failed_unresolved still 4', () => {
    const tasks = [...fourFailed(), task('t-5', 'done', at('08:00'), { completed_at: at('08:05') })];
    const s = deriveThreadStatus(tasks, null, 0, NOW);
    assert.notEqual(s.status, 'failed');
    assert.equal(s.status, 'ready');
    assert.equal(s.failed_unresolved, 4);
  });

  it('failed then a newer running task -> running; failed_unresolved still 1', () => {
    const tasks = [task('t-1', 'failed', at('06:00')), task('t-2', 'running', at('07:00'))];
    const s = deriveThreadStatus(tasks, null, 0, NOW);
    assert.equal(s.status, 'running');
    assert.equal(s.failed_unresolved, 1);
  });

  it('done then a NEWER failed -> failed', () => {
    const tasks = [task('t-1', 'done', at('08:00'), { completed_at: at('08:05') }), task('t-2', 'failed', at('09:00'))];
    const s = deriveThreadStatus(tasks, null, 0, NOW);
    assert.equal(s.status, 'failed');
    assert.equal(s.failed_unresolved, 1);
  });

  it('failed then a newer cancelled only -> still failed', () => {
    const tasks = [task('t-1', 'failed', at('06:00')), task('t-2', 'cancelled', at('07:00'))];
    assert.equal(deriveThreadStatus(tasks, null, 0, NOW).status, 'failed');
  });

  it('failed then a newer failed only -> failed', () => {
    const tasks = [task('t-1', 'failed', at('06:00')), task('t-2', 'failed', at('07:00'))];
    assert.equal(deriveThreadStatus(tasks, null, 0, NOW).status, 'failed');
  });

  it('failed then a newer WAITING received task -> not failed', () => {
    const tasks = [task('t-1', 'failed', at('06:00')), task('t-2', 'received', at('07:00'), { waiting: true })];
    const s = deriveThreadStatus(tasks, null, 0, NOW);
    assert.notEqual(s.status, 'failed');
    assert.equal(s.queued_count, 1);
    assert.equal(s.failed_unresolved, 1);
  });

  it('an OLDER done does not supersede a newer failure; a newer done supersedes an older one only', () => {
    const tasks = [
      task('t-1', 'failed', at('05:00')),
      task('t-2', 'done', at('06:00'), { completed_at: at('06:05') }),
      task('t-3', 'failed', at('07:00')),
    ];
    assert.equal(deriveThreadStatus(tasks, null, 0, NOW).status, 'failed');
  });

  it('equal created_at: task_id breaks the tie (later id is newer)', () => {
    const tasks = [task('t-1', 'failed', at('06:00')), task('t-2', 'running', at('06:00'))];
    assert.equal(deriveThreadStatus(tasks, null, 0, NOW).status, 'running');
    const rev = [task('t-2', 'failed', at('06:00')), task('t-1', 'running', at('06:00'))];
    assert.equal(deriveThreadStatus(rev, null, 0, NOW).status, 'failed');
  });
});
