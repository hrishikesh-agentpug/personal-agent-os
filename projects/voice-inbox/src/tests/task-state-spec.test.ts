/**
 * The task-state spec pins (request-status wave 1, WP-01): the declared
 * conditional edges, the event-less move, the derived live/terminal sets, the
 * one label map and the shared steer/landing marker fixture. Exports the spec
 * adds are read at run time through namespace imports so this file compiles
 * before they exist (noEmitOnError).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LedgerError,
  RECENT_CANDIDATES_SQL,
  TASK_STATES,
  TASK_TRANSITIONS,
  createTask,
  openLedger,
  transitionTask,
  upsertTenant,
  tenantIdForTelegramUser,
  type TaskState,
} from '../ledger.js';
import * as ledgerModule from '../ledger.js';
import * as contractsModule from '../contracts.js';
import { isWaitingMarker, type TaskEventKind } from '../contracts.js';
import { LIVE_MEMBER_STATES, THREAD_STATUS_WORDS } from '../thread-status.js';

const T_A = tenantIdForTelegramUser(111);

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

interface FixtureCase {
  name: string;
  payloads: unknown[];
  newest: number | null;
  waiting: boolean;
}

/** The shared marker vectors; each {"__raw__": text} entry maps to null (an
 *  unparseable stored payload_json). */
function loadMarkerCases(): FixtureCase[] {
  const raw = JSON.parse(
    readFileSync(join(PKG_ROOT, 'tests', 'fixtures', 'steer-marker-cases.json'), 'utf8')
  ) as { cases: Array<{ name: string; payloads: unknown[]; newest: number | null; waiting: boolean }> };
  return raw.cases.map((c) => ({
    ...c,
    payloads: c.payloads.map((p) =>
      p !== null && typeof p === 'object' && '__raw__' in (p as Record<string, unknown>) ? null : p
    ),
  }));
}

interface LedgerFixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
  cleanup: () => void;
}

function makeLedger(): LedgerFixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-task-state-spec-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
  return {
    db,
    dir,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function freshTask(fixture: LedgerFixture, tenantId: string): string {
  return createTask(fixture.db, tenantId, { source: 'text', requestText: 'spec pin task' }).task_id;
}

function taskState(fixture: LedgerFixture, tenantId: string, taskId: string): string {
  return (fixture.db
    .prepare('SELECT state FROM tasks WHERE task_id = ? AND tenant_id = ?')
    .get(taskId, tenantId) as { state: string }).state;
}

function eventCount(fixture: LedgerFixture, tenantId: string, taskId: string): number {
  return (fixture.db
    .prepare('SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND tenant_id = ?')
    .get(taskId, tenantId) as { n: number }).n;
}

// Run-time reads of the exports this wave adds (rule 8: never a named import
// for an export that does not exist yet at HEAD).
const transitionEventKinds = (): Readonly<Record<TaskState, readonly string[]>> =>
  (ledgerModule as unknown as Record<string, Readonly<Record<TaskState, readonly string[]>>>)['TRANSITION_EVENT_KINDS'];
const taskEdgeConditions = (): readonly string[] =>
  (ledgerModule as unknown as Record<string, readonly string[]>)['TASK_EDGE_CONDITIONS'];
const conditionalTransitions = (): Record<string, { from: string; to: string; pythonFlag: string; proof: string }> =>
  (ledgerModule as unknown as Record<string, Record<string, { from: string; to: string; pythonFlag: string; proof: string }>>)['TASK_CONDITIONAL_TRANSITIONS'];
const eventlessTransitions = (): readonly { from: string; to: string; writer: string }[] =>
  (ledgerModule as unknown as Record<string, readonly { from: string; to: string; writer: string }[]>)['EVENTLESS_TASK_TRANSITIONS'];
const terminalTaskStates = (): ReadonlySet<string> =>
  (ledgerModule as unknown as Record<string, ReadonlySet<string>>)['TERMINAL_TASK_STATES'];
const liveTaskStateList = (): readonly string[] =>
  (ledgerModule as unknown as Record<string, readonly string[]>)['LIVE_TASK_STATE_LIST'];
const liveTaskStates = (): ReadonlySet<string> =>
  (ledgerModule as unknown as Record<string, ReadonlySet<string>>)['LIVE_TASK_STATES'];
const liveStateSqlList = (): string =>
  (ledgerModule as unknown as Record<string, string>)['LIVE_STATE_SQL_LIST'];
const taskStateLabels = (): Record<string, string> =>
  (ledgerModule as unknown as Record<string, Record<string, string>>)['TASK_STATE_LABELS'];
const unknownTaskStateLabel = (): string =>
  (ledgerModule as unknown as Record<string, string>)['UNKNOWN_TASK_STATE_LABEL'];

const isWaitingTaskState = (state: string, waitingMarker: boolean | undefined): boolean =>
  (contractsModule as unknown as Record<string, (s: string, w: boolean | undefined) => boolean>)['isWaitingTaskState'](state, waitingMarker);
const newestSteerMarkerIndex = (payloads: readonly unknown[]): number =>
  (contractsModule as unknown as Record<string, (p: readonly unknown[]) => number>)['newestSteerMarkerIndex'](payloads);
const steerMarkerPrefilterSql = (): string =>
  (contractsModule as unknown as Record<string, string>)['STEER_MARKER_PREFILTER_SQL'];
const sqlStateList = (states: readonly string[]): string =>
  (contractsModule as unknown as Record<string, (s: readonly string[]) => string>)['sqlStateList'](states);

describe('task-state spec (request-status wave 1)', () => {
  it('A1 the live-run proof opens exactly one pair', () => {
    for (const from of TASK_STATES) {
      for (const to of TASK_STATES) {
        const f = makeLedger();
        try {
          const taskId = freshTask(f, T_A);
          f.db.prepare('UPDATE tasks SET state = ? WHERE task_id = ?').run(from, taskId);
          const eventsBefore = eventCount(f, T_A, taskId);
          const shouldPass = TASK_TRANSITIONS[from].includes(to) || (from === 'done' && to === 'cancelled');
          const call = () =>
            transitionTask(f.db, T_A, taskId, to as TaskState, {
              eventKind: transitionEventKinds()[to][0] as TaskEventKind,
              allowDoneWithLiveRun: true,
            });
          if (shouldPass) {
            const { task } = call();
            assert.equal(task.state, to, `expected ${from} -> ${to} to succeed`);
          } else {
            assert.throws(
              call,
              (err: unknown) => err instanceof LedgerError && err.code === 'illegal-transition',
              `expected ${from} -> ${to} refused`
            );
            assert.equal(taskState(f, T_A, taskId), from, `illegal ${from} -> ${to} must not write`);
            assert.equal(eventCount(f, T_A, taskId), eventsBefore, `illegal ${from} -> ${to} wrote an event`);
          }
        } finally {
          f.cleanup();
        }
      }
    }
  });

  it('A2 conditional edges are data', () => {
    const edges = conditionalTransitions();
    assert.deepEqual(Object.keys(edges), [...taskEdgeConditions()]);
    // Member dispatch suspension (WP-1): the dispatch_suspended pair is
    // proven by routes.ts' ingress gate via TransitionInput.allowDispatchSuspended.
    assert.deepEqual([...taskEdgeConditions()], [
      'live_run',
      'glance',
      'turn_member',
      'parked_followup',
      'dispatch_suspended',
      'dispatch_suspended_transcribing',
    ]);
    const expected: Record<string, { from: string; to: string }> = {
      live_run: { from: 'done', to: 'cancelled' },
      glance: { from: 'received', to: 'done' },
      turn_member: { from: 'failed', to: 'done' },
      parked_followup: { from: 'received', to: 'done' },
      dispatch_suspended: { from: 'received', to: 'done' },
      dispatch_suspended_transcribing: { from: 'transcribing', to: 'done' },
    };
    for (const condition of taskEdgeConditions()) {
      const edge = edges[condition];
      assert.ok(edge, `missing edge ${condition}`);
      assert.equal(edge.from, expected[condition].from, `${condition} from`);
      assert.equal(edge.to, expected[condition].to, `${condition} to`);
      assert.match(edge.pythonFlag, /^allow_[a-z_]+$/, `${condition} pythonFlag`);
      assert.equal(
        (TASK_TRANSITIONS[edge.from as TaskState] as readonly string[]).includes(edge.to),
        false,
        `${condition} edge ${edge.from} -> ${edge.to} is in the static table`
      );
    }
  });

  it('A3 the event-less move is declared', () => {
    assert.deepEqual(eventlessTransitions(), [
      { from: 'awaiting_input', to: 'running', writer: 'task_input.py cancel' },
    ]);
    assert.ok(
      (TASK_TRANSITIONS.awaiting_input as readonly string[]).includes('running'),
      'awaiting_input -> running must stay in the static table'
    );
  });

  it('A4 derived sets', () => {
    assert.deepEqual(
      [...terminalTaskStates()].sort(),
      ['cancelled', 'done', 'failed', 'transcribe_failed']
    );
    assert.deepEqual(liveTaskStateList(), [
      'received',
      'transcribing',
      'routed',
      'running',
      'awaiting_input',
    ]);
    for (const state of TASK_STATES) {
      assert.notEqual(
        terminalTaskStates().has(state),
        liveTaskStates().has(state),
        `${state} is in both or neither set`
      );
      assert.ok(
        terminalTaskStates().has(state) || liveTaskStates().has(state),
        `${state} missing from the union`
      );
    }
    assert.deepEqual(
      [...LIVE_MEMBER_STATES].sort(),
      [...liveTaskStates()].sort(),
      'thread-status LIVE_MEMBER_STATES drifted from ledger LIVE_TASK_STATES'
    );
    assert.equal(liveStateSqlList(), "'received','transcribing','routed','running','awaiting_input'");
    assert.ok(
      RECENT_CANDIDATES_SQL.includes(
        "SUM(CASE WHEN state IN ('received','transcribing','routed','running','awaiting_input') THEN 1 ELSE 0 END) AS live_n,"
      ),
      'RECENT_CANDIDATES_SQL live_n line changed'
    );
  });

  it('A5 the one label map', () => {
    assert.deepEqual(taskStateLabels(), {
      received: 'Recorded',
      transcribing: 'Transcribing',
      routed: 'Routed',
      running: 'Running',
      awaiting_input: 'Needs You',
      transcribe_failed: 'Couldn’t hear that',
      done: 'Done',
      failed: 'Didn’t work',
      cancelled: 'Cancelled',
    });
    assert.equal(unknownTaskStateLabel(), 'Unknown');
    const labels = taskStateLabels();
    assert.equal(THREAD_STATUS_WORDS.needs_you, labels.awaiting_input);
    assert.equal(labels.awaiting_input, 'Needs You');
    assert.equal(THREAD_STATUS_WORDS.recorded, labels.received);
    for (const token of ['transcribing', 'routed', 'running', 'done', 'cancelled'] as const) {
      assert.equal(THREAD_STATUS_WORDS[token], labels[token], `shared word ${token}`);
    }
  });

  it('A6 WAITING vectors', () => {
    for (const c of loadMarkerCases()) {
      const idx = newestSteerMarkerIndex(c.payloads);
      assert.equal(idx, c.newest ?? -1, `${c.name}: newest marker index`);
      assert.equal(
        isWaitingTaskState('received', idx >= 0 && isWaitingMarker(c.payloads[idx])),
        c.waiting,
        `${c.name}: waiting verdict`
      );
    }
    assert.equal(isWaitingTaskState('running', true), false);
    assert.equal(isWaitingTaskState('routed', true), true);
    assert.equal(isWaitingTaskState('received', undefined), false);
    assert.equal(
      steerMarkerPrefilterSql(),
      `(payload_json LIKE '%"steer_outcome"%' OR payload_json LIKE '%"landed"%')`
    );
    assert.equal(sqlStateList(['received', 'routed']), "'received','routed'");
    assert.throws(() => sqlStateList(["x'"]));
  });
});
