/**
 * Bulk redirect UI (operator ruling 2026-12-07): "Redirect should redirect
 * everything above it and including itself, and prompts below, even in the
 * UI, should shift to below the turn."
 *
 * The server folds every unresolved prompt ABOVE the clicked one into the new
 * redirect turn (started_instead_as — steer-api SA10). This suite drives the
 * REAL foldStartedInstead over that payload shape and pins the render-order
 * half: the folded copies disappear, the new turn becomes the carrier, and
 * every prompt still waiting ABOVE it renders BELOW the carrier.
 *
 * REAL functions sliced from public/app.js (the steer-queue-ui idiom).
 * RED ON HEAD by construction: on the pre-edit tree foldStartedInstead only
 * deletes the folded copies and never re-orders, so every shift assertion
 * below fails.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

/** The shipped pending-followup state list, injected so isPendingFollowup
 *  reads the same words the client ships. */
const FU_PENDING_SRC = /const FU_PENDING_STATES = \[([^\]]*)\]/.exec(APP_SRC)?.[1];
assert.ok(FU_PENDING_SRC, 'FU_PENDING_STATES not found in public/app.js');
const FU_PENDING_STATES: string[] = JSON.parse('[' + FU_PENDING_SRC.replace(/'/g, '"') + ']');

function loadFold(): (conv: unknown) => { tasks: Array<{ task_id: string }>; task_count?: number } {
  // The collaborators are built from their own slices into REAL functions
  // (a source string is not callable — the sandbox would see undefined).
  const isWaitingTask = new Function(
    sliceFn(APP_SRC, 'isWaitingTask') + '\n; return isWaitingTask;'
  )() as (task: unknown) => boolean;
  const isPendingFollowup = new Function(
    'FU_PENDING_STATES',
    sliceFn(APP_SRC, 'isPendingFollowup') + '\n; return isPendingFollowup;'
  )(FU_PENDING_STATES) as (task: unknown) => boolean;
  const factory = new Function(
    'FU_PENDING_STATES', 'isWaitingTask', 'isPendingFollowup',
    sliceFn(APP_SRC, 'foldStartedInstead') + '\n; return { foldStartedInstead };'
  );
  const api = factory(FU_PENDING_STATES, isWaitingTask, isPendingFollowup);
  return api.foldStartedInstead as (conv: unknown) => { tasks: Array<{ task_id: string }>; task_count?: number };
}

/** A waiting prompt (§2.3 client rule: routed + newest marker queued). */
function waitingTask(id: string, createdAt: string): Record<string, unknown> {
  return {
    task_id: id, state: 'routed', created_at: createdAt,
    events: [{ kind: 'task.progress', payload: { steer_outcome: 'queued' } }],
  };
}

/** A cancelled copy of the bulk fold: the redirect turn D carried it instead. */
function foldedCopy(id: string, insteadAs: string): Record<string, unknown> {
  return {
    task_id: id, state: 'cancelled', created_at: '2026-12-07T00:00:01Z',
    events: [{ kind: 'task.cancelled', payload: { by: 'operator', started_instead_as: insteadAs } }],
  };
}

describe('bulk redirect fold order (operator ruling 2026-12-07)', () => {
  it('folds every above copy and shifts the prompts still waiting above the carrier BELOW it', () => {
    const fold = loadFold();
    const carrier = { task_id: 'vi-00000000000d', state: 'received', created_at: '2026-12-07T00:00:05Z', events: [] };
    const conv = {
      task_count: 5,
      tasks: [
        { task_id: 'vi-00000000000a', state: 'done', created_at: '2026-12-07T00:00:00Z', events: [] },
        foldedCopy('vi-00000000000b', carrier.task_id),
        foldedCopy('vi-00000000000c', carrier.task_id),
        waitingTask('vi-00000000000e', '2026-12-07T00:00:04Z'),
        carrier,
      ],
    };
    const out = fold(conv);
    assert.deepEqual(
      out.tasks.map((t) => t.task_id),
      ['vi-00000000000a', carrier.task_id, 'vi-00000000000e'],
      'the waiting prompt renders below the redirect turn'
    );
    assert.equal(out.task_count, 3, 'the folded copies leave the count');
  });

  it('shifts every still-waiting prompt above the carrier, not just the first', () => {
    const fold = loadFold();
    const carrier = { task_id: 'vi-00000000000d', state: 'received', created_at: '2026-12-07T00:00:07Z', events: [] };
    const conv = {
      tasks: [
        foldedCopy('vi-00000000000b', carrier.task_id),
        waitingTask('vi-00000000000e', '2026-12-07T00:00:04Z'),
        waitingTask('vi-00000000000f', '2026-12-07T00:00:06Z'),
        carrier,
      ],
    };
    const out = fold(conv);
    assert.deepEqual(
      out.tasks.map((t) => t.task_id),
      [carrier.task_id, 'vi-00000000000e', 'vi-00000000000f'],
      'both prompts trail the carrier in send order'
    );
  });

  it('leaves the order alone when nothing is waiting above the carrier', () => {
    const fold = loadFold();
    const carrier = { task_id: 'vi-00000000000d', state: 'received', created_at: '2026-12-07T00:00:07Z', events: [] };
    const conv = {
      task_count: 2,
      tasks: [
        foldedCopy('vi-00000000000b', carrier.task_id),
        carrier,
      ],
    };
    const out = fold(conv);
    assert.deepEqual(out.tasks.map((t) => t.task_id), [carrier.task_id]);
  });

  it('never hides the only copy: a cancelled fold whose carrier is absent stays, and nothing re-orders', () => {
    const fold = loadFold();
    const waiting = waitingTask('vi-00000000000e', '2026-12-07T00:00:04Z');
    const conv = {
      tasks: [
        foldedCopy('vi-00000000000b', 'vi-999999999999'),
        waiting,
      ],
    };
    const out = fold(conv);
    assert.deepEqual(out.tasks.map((t) => t.task_id), ['vi-00000000000b', waiting.task_id]);
  });

  it('the fold covers started_instead_as only — a superseded_by copy still renders', () => {
    const fold = loadFold();
    const superseded = {
      task_id: 'vi-00000000000b', state: 'cancelled', created_at: '2026-12-07T00:00:01Z',
      events: [{ kind: 'task.cancelled', payload: { superseded_by: 'vi-00000000000d' } }],
    };
    const carrier = { task_id: 'vi-00000000000d', state: 'received', created_at: '2026-12-07T00:00:07Z', events: [] };
    const conv = { tasks: [superseded, carrier] };
    const out = fold(conv);
    assert.deepEqual(out.tasks.map((t) => t.task_id), ['vi-00000000000b', carrier.task_id]);
  });
});

/**
 * The rename + confirm (operator wording pass 2026-12-07): the waiting line's
 * start button reads "Answer together now", names the count in one confirm
 * sheet when something is actually waiting above, and the count mirrors the
 * server's fold set (unresolved above, minus undecided drafts, minus live
 * work the client cannot see).
 */
describe('answer-together-now wording + count (operator wording pass 2026-12-07)', () => {
  it('the button is count-aware and hands conv to the gated start (round-2 C/D)', () => {
    const actions = sliceFn(APP_SRC, 'waitingActions');
    assert.match(actions, /bulkRedirectCount\(task, conv\) > 0 \? 'Answer together now' : 'Redirect now'/,
      'N>=1 answers together; N=0 keeps the single-prompt verb');
    assert.match(APP_SRC, /startWaitingNow\(task, conv\)/, 'the tap passes the conversation for the count');
    const start = sliceFn(APP_SRC, 'startWaitingNow');
    assert.match(start, /bulkRedirectCount\(task, conv\)/, 'the start gates on the above-count');
    assert.match(start, /openBulkRedirectConfirmSheet\(aboveCount, runningKnown, proceed\)/,
      'a count above zero confirms first, with the running-turn knowledge');
    assert.match(start, /const runningKnown = /, 'the running sentence is conditional (round-2 D)');
    assert.match(start, /'Could not answer together now: '/, 'the fold failure notice names the same verb');
    assert.match(start, /'Could not start it now: '/, 'the N=0 notice keeps the original wording');
  });

  it('bulkRedirectCount counts unresolved prompts above, excluding undecided drafts and live work', () => {
    const factory = new Function(
      sliceFn(APP_SRC, 'bulkRedirectCount') + '\n; return { bulkRedirectCount };'
    );
    const { bulkRedirectCount } = factory() as { bulkRedirectCount: (t: unknown, c: unknown) => number };
    const clicked = { task_id: 'vi-00000000000c', state: 'routed' };
    const conv = {
      tasks: [
        { task_id: 'vi-00000000000a', state: 'routed' },
        { task_id: 'vi-00000000000b', state: 'received', followup: { state: 'deciding' } },
        { task_id: 'vi-00000000000d', state: 'awaiting_input' },
        { task_id: 'vi-00000000000e', state: 'running' },
        { task_id: 'vi-00000000000f', state: 'transcribing' },
        { task_id: 'vi-00000000000g', state: 'cancelled' },
        clicked,
        { task_id: 'vi-00000000000h', state: 'routed' },
      ],
    };
    assert.equal(bulkRedirectCount(clicked, conv), 2, 'the queued one and the parked ask; never drafts, running or below');
    assert.equal(bulkRedirectCount(clicked, { tasks: [clicked] }), 0, 'nothing above, nothing to confirm');
    assert.equal(bulkRedirectCount(clicked, { tasks: [] }), 0);
  });

  it('the confirm sheet names the count in plain words, and the running sentence only when a turn runs (round-2 D)', () => {
    const doc = { activeElement: null, body: { append: (..._k: unknown[]) => {} } };
    const factory = new Function(
      'h', 'document', 'closeSheet', 'armSheetKeyboard',
      'let sheetEl = null; let scrimEl = null; let sheetTrigger = null;\n'
      + sliceFn(APP_SRC, 'openBulkRedirectConfirmSheet')
      + '\n; return { openBulkRedirectConfirmSheet, __els: () => ({ sheetEl }) };'
    );
    const h = (tag: string, attrs?: Record<string, unknown>, ...kids: unknown[]) => ({
      tag, attrs: attrs ?? {}, kids,
      addEventListener: () => {},
      focus: () => {},
    });
    const api = factory(
      h, doc, () => {}, () => {},
    ) as {
      openBulkRedirectConfirmSheet: (n: number, runningKnown: boolean, onAnswer: () => void) => void;
      __els: () => { sheetEl: { kids: unknown[] } | null };
    };
    let answered = 0;
    api.openBulkRedirectConfirmSheet(2, true, () => { answered += 1; });
    const withRunning = JSON.stringify(api.__els().sheetEl?.kids);
    assert.ok(withRunning.includes('Answer together now?'), 'the pill names the verb');
    assert.ok(withRunning.includes('2 messages'), 'the count is in plain words');
    assert.ok(withRunning.includes('waiting above together with this one'), 'the sheet says what happens');
    assert.ok(withRunning.includes('The turn currently running stops'), 'the running sentence when one runs');
    assert.ok(withRunning.includes('Answer together'), 'the primary button');
    assert.ok(withRunning.includes('Not now'), 'the escape hatch');
    api.openBulkRedirectConfirmSheet(2, false, () => { answered += 1; });
    const withoutRunning = JSON.stringify(api.__els().sheetEl?.kids);
    assert.ok(withoutRunning.includes('The turn currently running stops') === false,
      'no running-turn claim when nothing is known to run');
    assert.equal(answered, 0, 'answering happens only through the buttons');
  });
});
