/**
 * AF-15 (audit-fix wave): the lane word in deriveActivity.
 *
 * `escalated` is the one state that asks the operator ("needs you"); an
 * unlisted state must read 'unknown', never a claim that the operator is
 * needed. readLaneRows admits only the six LANE_STATES today, so the last
 * arm guards future readers. The can-fail property: a cast 'paused' lane
 * must flip the word from "needs you" to "unknown" once the fix lands —
 * before the fix, LW2 fails and LW1/LW3 pass (red-first record).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveAttention,
  deriveActivity,
  type SystemSurfaceInput,
  type SystemLaneRow,
} from '../system-surface.js';

const NOW = Date.parse('2026-10-29T12:00:00.000Z');

function lane(partial: Partial<SystemLaneRow>): SystemLaneRow {
  return {
    laneId: partial.laneId ?? 'lane-x',
    taskId: partial.taskId ?? null,
    brief: partial.brief ?? 'nightly sweep',
    state: partial.state ?? 'done',
    startedAt: partial.startedAt ?? '2026-10-29T11:00:00.000Z',
    lastTransitionAt: partial.lastTransitionAt ?? '2026-10-29T11:05:00.000Z',
    live: partial.live ?? false,
    note: partial.note ?? '',
  };
}

function input(partial: Partial<SystemSurfaceInput>): SystemSurfaceInput {
  return {
    lanes: partial.lanes ?? [],
    maintenance: partial.maintenance ?? [],
    improver: partial.improver ?? [],
    findings: partial.findings ?? [],
    doctor: partial.doctor ?? null,
    now: partial.now ?? NOW,
  };
}

// ---------------------------------------------------------------------------
// LW1 — the six listed states keep their words
// ---------------------------------------------------------------------------

describe('deriveActivity lane word', () => {
  it('the six listed states keep their words', () => {
    const expected: Array<[SystemLaneRow['state'], string]> = [
      ['started', 'starting'],
      ['running', 'working'],
      ['blocked', 'blocked'],
      ['done', 'done'],
      ['failed', 'failed'],
      ['escalated', 'needs you'],
    ];
    for (const [state, word] of expected) {
      const activity = deriveActivity(input({ lanes: [lane({ laneId: 'lw', state })] }));
      assert.equal(activity.length, 1);
      assert.equal(activity[0].kind, 'lane');
      assert.equal(activity[0].state, word, `a ${state} lane must read "${word}"`);
    }
  });

  // -------------------------------------------------------------------------
  // LW2 — an unlisted state reads unknown, never needs you
  // -------------------------------------------------------------------------

  it("an unlisted state reads unknown, never needs you", () => {
    const paused = { ...lane({ laneId: 'lw-paused' }), state: 'paused' as unknown as SystemLaneRow['state'] };
    const activity = deriveActivity(input({ lanes: [paused] }));
    assert.equal(activity.length, 1);
    assert.equal(activity[0].state, 'unknown',
      'an unlisted lane state must read unknown — "needs you" would claim the operator is needed');
  });
});

// ---------------------------------------------------------------------------
// LW3 — attention is unchanged
// ---------------------------------------------------------------------------

describe('deriveAttention', () => {
  it("attention is unchanged: failed → lane-failed, escalated → lane-escalated, nothing for the others", () => {
    const listed: SystemLaneRow['state'][] = ['started', 'running', 'blocked', 'done', 'failed', 'escalated'];
    const lanes = listed.map((state, i) => lane({ laneId: 'at-' + i, state }));
    const items = deriveAttention(input({ lanes }));
    assert.deepEqual(items.map((i) => i.id).sort(), ['lane-at-4', 'lane-at-5']);
    const kinds = Object.fromEntries(items.map((i) => [i.id, i.kind]));
    assert.equal(kinds['lane-at-4'], 'lane-failed');
    assert.equal(kinds['lane-at-5'], 'lane-escalated');

    const paused = { ...lane({ laneId: 'at-paused' }), state: 'paused' as unknown as SystemLaneRow['state'] };
    assert.equal(deriveAttention(input({ lanes: [paused] })).length, 0,
      "an unlisted state raises no attention item either");
  });
});
