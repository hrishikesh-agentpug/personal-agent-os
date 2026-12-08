/**
 * Timing sheet (2026-12-06 turn-timing slice 2): tapping the .turn-timing
 * line opens a bottom sheet with the turn's whole story on one card — asked,
 * queued (only at >= 60 s), routed (only when a routed marker exists), work
 * started, each answer part in `at` order with its gap, replied (Stopped/
 * Failed on a cancelled/failed turn). Rows only for phases the turn has;
 * an unparsable part stamp omits that row; no parsable ask stamp refuses the
 * sheet. Pure builder sliced from public/app.js, fixed clocks throughout.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

/** A top-level `function <name>(` through the first column-0 `}`. */
function sliceFunction(name: string): string {
  const at = APP_SRC.indexOf(`\nfunction ${name}(`);
  assert.notEqual(at, -1, `function ${name} not found in public/app.js`);
  const end = APP_SRC.indexOf('\n}', at + 1);
  assert.notEqual(end, -1, `function ${name} has no closing brace`);
  return APP_SRC.slice(at + 1, end + 2);
}

const iso = (y: number, mo: number, d: number, h: number, mi = 0, s = 0): string =>
  new Date(y, mo, d, h, mi, s).toISOString();

interface SheetRow { label: string; stamp: string; gap: string | null }

function loadBuilder(): {
  timingSheetRows: (task: any, timing: any) => SheetRow[] | null;
  duration: (ms: number) => string;
  clockTime: (isoStr: string) => string;
} {
  const preamble = `var TERMINAL_STATES = ['done', 'failed', 'cancelled', 'transcribe_failed'];\n`
    + sliceFunction('isTerminal');
  return new Function(
    preamble + '\n' +
    ['duration', 'clockTime', 'replyTimeLabel', 'plainGlanceText', 'partRowText', 'timingStamp', 'timingSheetRows'].map(sliceFunction).join('\n') +
    '\n; return { timingSheetRows, duration, clockTime };'
  )() as any;
}

/** A done turn: asked 21:04, work started 21:05:05, completed 21:06:40. */
function doneTask(extra: Record<string, any> = {}): Record<string, any> {
  return {
    task_id: 'vi-t000000002',
    state: 'done',
    created_at: iso(2026, 11, 7, 21, 4, 12),
    updated_at: iso(2026, 11, 7, 21, 6, 40),
    result_summary: 'All done.',
    events: [
      { kind: 'task.received', ts: iso(2026, 11, 7, 21, 4, 15) },
      { kind: 'task.progress', payload: { step: 'Working on it' }, ts: iso(2026, 11, 7, 21, 5, 5) },
      { kind: 'task.completed', ts: iso(2026, 11, 7, 21, 6, 40) },
    ],
    ...extra,
  };
}

/** The bare sheet stamp in replyTimeLabel's own words (unpadded hour, no
 *  date — a one-turn timeline needs no date per row) — what timingStamp()
 *  prints after the one-clock-style fix (F-O1). */
const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

describe('timing sheet rows (2026-12-06 turn-timing slice 2)', () => {
  const fns = loadBuilder();

  function rowsOf(task: Record<string, any>): SheetRow[] {
    // turnTiming is sliced in turn-timing.test.ts; here the builder receives
    // its output, produced by the same real function for fixture realism.
    const turnTiming = new Function(
      `var TERMINAL_STATES = ['done', 'failed', 'cancelled', 'transcribe_failed'];\n`
      + sliceFunction('isTerminal') + '\n'
      + ['replyTimestamp', 'isSteerMarkerEvent', 'isWorkProgressEvent', 'turnTiming'].map(sliceFunction).join('\n')
      + '\n; return turnTiming;'
    )() as (t: any) => any;
    return fns.timingSheetRows(task, turnTiming(task)) as SheetRow[];
  }

  it('TS1 a full happy turn: every phase row, stamps and >= 60 s gaps, in story order', () => {
    const task = doneTask({
      events: [
        { kind: 'task.received', ts: iso(2026, 11, 7, 21, 4, 15) },
        { kind: 'task.routed', ts: iso(2026, 11, 7, 21, 4, 40) },
        { kind: 'task.progress', payload: { step: 'Working on it' }, ts: iso(2026, 11, 7, 21, 5, 5) },
        { kind: 'task.completed', ts: iso(2026, 11, 7, 21, 6, 40) },
      ],
    });
    const rows = rowsOf(task);
    assert.deepEqual(rows.map((r) => r.label), ['Asked', 'Routed', 'Work started', 'Replied']);
    assert.equal(rows[0].stamp, clock(Date.parse(iso(2026, 11, 7, 21, 4, 12))));
    assert.equal(rows[3].stamp, clock(Date.parse(iso(2026, 11, 7, 21, 6, 40))));
    // Work started -> Replied is 95 s here: the gap shows on the Replied row.
    assert.equal(rows[3].gap, fns.duration(Date.parse(iso(2026, 11, 7, 21, 6, 40)) - Date.parse(iso(2026, 11, 7, 21, 5, 5))), rows[3].gap as string);
    // Asked -> Routed is 28 s and Routed -> Work started is 25 s: no gaps.
    assert.equal(rows[1].gap, null, rows[1].gap as string);
    assert.equal(rows[2].gap, null, rows[2].gap as string);
    // Queue gap 53 s: under the 60 s line, no Queued row.
    assert.ok(!rows.some((r) => r.label === 'Queued'));
  });

  it('TS2 the Queued row exists only when the queue gap reached 60 s', () => {
    const queued = doneTask({
      events: [
        { kind: 'task.received', ts: iso(2026, 11, 7, 21, 4, 15) },
        { kind: 'task.progress', payload: { step: 'Working on it' }, ts: iso(2026, 11, 7, 21, 6, 30) },
        { kind: 'task.completed', ts: iso(2026, 11, 7, 21, 6, 40) },
      ],
    });
    const rows = rowsOf(queued);
    assert.deepEqual(rows.map((r) => r.label), ['Asked', 'Queued', 'Work started', 'Replied']);
    const queuedRow = rows[1];
    assert.equal(queuedRow.stamp, fns.duration(Date.parse(iso(2026, 11, 7, 21, 6, 30)) - Date.parse(iso(2026, 11, 7, 21, 4, 12))), queuedRow.stamp);
    const fast = doneTask(); // work started 53 s after the ask
    const fastRows = rowsOf(fast);
    assert.ok(!fastRows.some((r) => r.label === 'Queued'), fastRows.map((r) => r.label).join(','));
  });

  it('TS3 no routed marker -> no Routed row', () => {
    const rows = rowsOf(doneTask());
    assert.deepEqual(rows.map((r) => r.label), ['Asked', 'Work started', 'Replied']);
  });

  it('TS4 part rows: in `at` order, under their title/lead-in, each with its gap from the previous row', () => {
    const task = doneTask({
      events: [
        { kind: 'task.received', ts: iso(2026, 11, 7, 21, 4, 15) },
        { kind: 'task.progress', payload: { step: 'Working on it' }, ts: iso(2026, 11, 7, 21, 5, 5) },
        { kind: 'task.result_ready', payload: { part: { key: 'plan' } }, ts: iso(2026, 11, 7, 21, 5, 45) },
        { kind: 'task.completed', ts: iso(2026, 11, 7, 21, 6, 40) },
      ],
      answer_parts: [
        { id: 'p1', origin: 'worker', order: 1, at: iso(2026, 11, 7, 21, 5, 45), rev: 1, title: 'Plan', text: 'The plan.', folded: false, after_final: false },
        { id: 'p2', origin: 'worker', order: 2, at: iso(2026, 11, 7, 21, 6, 20), rev: 1, title: 'Findings', text: 'The numbers.', folded: false, after_final: false },
        { id: 'p3', origin: 'ask', order: 3, at: iso(2026, 11, 7, 21, 7, 5), rev: 1, text: 'The quick answer.', question: 'How long did the whole thing take?', folded: false, after_final: true },
      ],
    });
    const rows = rowsOf(task);
    const partRows = rows.filter((r) => r.label.startsWith('· '));
    // answer_parts is publication order on the wire; rows follow it, ask rows lead with the question.
    assert.deepEqual(partRows.map((r) => r.label), ['· Plan', '· Findings', '· How long did the whole thing take?'], 'publication order, ask rows lead with the question');
    assert.equal(partRows[0].stamp, clock(Date.parse(iso(2026, 11, 7, 21, 5, 45))));
    assert.equal(partRows[1].stamp, clock(Date.parse(iso(2026, 11, 7, 21, 6, 20))));
    // part gaps always show, from the previous row's time
    assert.equal(partRows[0].gap, fns.duration(Date.parse(iso(2026, 11, 7, 21, 5, 45)) - Date.parse(iso(2026, 11, 7, 21, 5, 5))), partRows[0].gap as string);
    assert.equal(partRows[1].gap, fns.duration(Date.parse(iso(2026, 11, 7, 21, 6, 20)) - Date.parse(iso(2026, 11, 7, 21, 5, 45))), partRows[1].gap as string);
    // Replied closes the sheet after the last part
    assert.equal(rows[rows.length - 1].label, 'Replied');
    assert.equal(rows[rows.length - 1].stamp, clock(Date.parse(iso(2026, 11, 7, 21, 6, 40))));
  });

  it('TS5 a cancelled turn closes with Stopped, a failed one with Failed — never Replied', () => {
    const cancelledRows = rowsOf(doneTask({ state: 'cancelled', result_summary: '' }));
    assert.ok(!cancelledRows.some((r) => r.label === 'Replied'), cancelledRows.map((r) => r.label).join(','));
    assert.equal(cancelledRows[cancelledRows.length - 1].label, 'Stopped');
    assert.equal(cancelledRows[cancelledRows.length - 1].stamp, clock(Date.parse(iso(2026, 11, 7, 21, 6, 40))));
    const failedRows = rowsOf(doneTask({ state: 'failed', result_summary: '' }));
    assert.equal(failedRows[failedRows.length - 1].label, 'Failed');
  });

  it('TS6 an unparsable part stamp omits that row and keeps the others intact', () => {
    const task = doneTask({
      answer_parts: [
        { id: 'p1', origin: 'worker', order: 1, at: 'garbage', rev: 1, title: 'Broken', text: 'x', folded: false, after_final: false },
        { id: 'p2', origin: 'worker', order: 2, at: iso(2026, 11, 7, 21, 5, 45), rev: 1, title: 'Good', text: 'y', folded: false, after_final: false },
      ],
    });
    const rows = rowsOf(task);
    assert.deepEqual(rows.filter((r) => r.label.startsWith('· ')).map((r) => r.label), ['· Good']);
    assert.ok(rows.every((r) => !r.stamp.includes('NaN') && !(r.gap ?? '').includes('NaN')));
  });

  it('TS7 no parsable ask stamp -> the sheet is refused (null), never an empty card', () => {
    assert.equal(fns.timingSheetRows(doneTask({ created_at: 'not-a-timestamp' }), {
      askedMs: null, startMs: null, replyMs: null, endMs: null, queueMs: null, workMs: null, totalMs: null,
    }), null);
    assert.equal(fns.timingSheetRows(doneTask(), null), null);
  });

  it('TS8 source pins: the line is a real tap target wired to openTimingSheet, chrome follows the sheet pattern', () => {
    const line = /function turnTimingLineNode[\s\S]*?\n}/.exec(APP_SRC)?.[0] ?? '';
    assert.ok(line.includes('openTimingSheet(task, conv)'), 'the timing line opens the sheet on tap');
    assert.ok(line.includes('suppressClickOnce'), 'the tap honours the suppressClickOnce contract');
    assert.ok(line.includes("type: 'button'"), 'button semantics for keyboard/AT');
    const sheet = /function openTimingSheet[\s\S]*?\n}/.exec(APP_SRC)?.[0] ?? '';
    assert.ok(sheet.includes("class: 'sheet"), 'same bottom-sheet chrome');
    assert.ok(sheet.includes("role: 'dialog'"), 'dialog semantics');
    assert.ok(sheet.includes('armSheetKeyboard()'), 'Escape/backdrop close via the shared chrome');
    assert.ok(sheet.includes('scrimEl.addEventListener'), 'backdrop tap closes');
  });
});
