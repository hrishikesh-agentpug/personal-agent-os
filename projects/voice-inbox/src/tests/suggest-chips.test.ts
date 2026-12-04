/**
 * Suggest-chips tests (AI-234, 2026-09-14; short-press-sends/long-press-edits
 * 2026-09-24): the PWA renders quick-reply chips under the answer card when
 * the task carries suggested_items and the conversation is non-terminal. A
 * short tap sends the chip's label as the reply outright (sendSuggestedReply,
 * the same continuesTaskId/steer path createTask always used); a long-press
 * or right-click opens the composer (openComposer — openTextSheet retired in
 * the 2026-10-24 unified composer) pre-filled with the label so it can be
 * edited before sending — no new submit route, no new POST /tasks field.
 *
 * The PWA has no DOM harness in this suite; these are structural source-code
 * assertions (the sync-twins.test.ts idiom): they pin the rendering gate, the
 * CSS class, the click/long-press handler shapes, and the prefill support in
 * openComposer — so a drift in any of those surfaces here.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function readAppJs(): string {
  return readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
}

describe('AI-234 suggest-chips: renderTurnContent chip row', () => {
  const src = readAppJs();

  it('renders a .suggest-chips row from parsed suggested items', () => {
    // 2026-09-15 fix: tasks.suggested_items is a TEXT column — the API
    // delivers the raw JSON string, so the old Array.isArray(task
    // .suggested_items) gate was false for every row and the chips never
    // rendered. The gate now runs on the PARSED labels.
    assert.ok(
      src.includes('suggestedItemLabels(task)'),
      'renderTurnContent must parse suggested_items via suggestedItemLabels(task)'
    );
    assert.ok(
      src.includes('suggestedLabels.length'),
      'the chip gate must check the parsed label count'
    );
    assert.ok(
      src.includes("'suggest-chips'"),
      'the chip container must use class "suggest-chips"'
    );
  });

  it('offers chips on the newest answered turn, not only after a reply', () => {
    assert.ok(src.includes('chipsStillOffered(task, conv)'), 'chip block must use chipsStillOffered');
    const fn = src.match(/function chipsStillOffered[\s\S]*?\r?\n}\r?\n/);
    assert.ok(fn, 'chipsStillOffered not found');
    assert.ok(!fn[0].includes('isTerminal'), 'a done conversation must still show chips');
    assert.ok(fn[0].includes("task.state !== 'done'"), 'only answered turns');
    assert.ok(fn[0].includes('latest_task_id'), 'only the newest turn');
  });

  it('renders one .chip button per suggested item', () => {
    const chipBlock = src.match(
      /suggestedLabels\.length[\s\S]*?\)\)\)\);/
    );
    assert.ok(chipBlock);
    assert.ok(
      chipBlock[0].includes("'chip'"),
      'each chip must use class "chip"'
    );
    assert.ok(
      chipBlock[0].includes('suggestedLabels.map'),
      'chips must map over the parsed labels'
    );
  });

  it('a short tap calls sendSuggestedReply(label, conv), swallowing a long-press click', () => {
    const chipBlock = src.match(
      /suggestedLabels\.length[\s\S]*?\)\)\)\);/
    );
    assert.ok(chipBlock);
    assert.ok(
      chipBlock[0].includes('sendSuggestedReply(label, conv)'),
      'chip short-tap must call sendSuggestedReply(label, conv)'
    );
    assert.ok(
      chipBlock[0].includes('suppressClickOnce'),
      'chip onclick must check suppressClickOnce so a long-press release does not also send'
    );
  });

  it('a long-press/right-click opens the composer pre-filled for editing', () => {
    const chipBlock = src.match(
      /suggestedLabels\.length[\s\S]*?\)\)\)\);/
    );
    assert.ok(chipBlock);
    assert.ok(
      chipBlock[0].includes('wireFeedbackGestures'),
      'chip must wire the shared long-press gesture helper'
    );
    // openTextSheet retired into openComposer (2026-10-24 unified composer) —
    // the long-press still lands in the ONE compose surface, pre-filled.
    assert.ok(
      chipBlock[0].includes('openComposer'),
      'chip long-press must call openComposer'
    );
    assert.ok(
      chipBlock[0].includes('prefill:'),
      'chip long-press must pass prefill to openComposer'
    );
    assert.ok(
      chipBlock[0].includes('continuesTaskId:'),
      'chip long-press must pass continuesTaskId to openComposer'
    );
    assert.ok(
      chipBlock[0].includes('steer:'),
      'chip long-press must pass steer to openComposer'
    );
  });

  it('does not introduce a new submit route for chips', () => {
    const chipBlock = src.match(
      /suggestedLabels\.length[\s\S]*?\)\)\)\);/
    );
    assert.ok(chipBlock);
    assert.ok(
      !chipBlock[0].includes('POST'),
      'chip rendering must not introduce a new POST route'
    );
  });
});

describe('AI-234 suggest-chips: sendSuggestedReply direct-send path', () => {
  const src = readAppJs();

  it('sendSuggestedReply sends the label via createTask using the same continue/steer shape', () => {
    const fnBlock = src.match(
      /async function sendSuggestedReply\([\s\S]*?\n}/
    );
    assert.ok(fnBlock, 'sendSuggestedReply function not found');
    assert.ok(
      fnBlock[0].includes('createTask('),
      'sendSuggestedReply must call createTask'
    );
    assert.ok(
      fnBlock[0].includes('text: label'),
      'sendSuggestedReply must send the chip label as the task text'
    );
    assert.ok(
      fnBlock[0].includes('continuesTaskId: conv.latest_task_id'),
      'sendSuggestedReply must pass continuesTaskId: conv.latest_task_id'
    );
    assert.ok(
      fnBlock[0].includes('replySteerMode(conv)'),
      'sendSuggestedReply must derive steer via replySteerMode(conv)'
    );
  });
});

describe('AI-234 suggest-chips: openComposer prefill support', () => {
  const src = readAppJs();

  it('openComposer reads opts.prefill and sets the field value', () => {
    assert.ok(
      src.includes('o.prefill'),
      'openComposer must reference its prefill opt'
    );
    // The prefill must SET the field value, not just append text.
    assert.ok(
      /if\s*\(\s*o\.prefill\s*\)\s*\{\s*field\.value\s*=\s*o\.prefill/.test(src),
      'openComposer must set field.value = o.prefill when prefill is provided'
    );
  });

  it('openComposer places the cursor at the end when pre-filled', () => {
    assert.ok(
      src.includes('setSelectionRange(field.value.length, field.value.length)'),
      'openComposer must place the cursor at the end of pre-filled text'
    );
  });
});

describe('AI-234 suggest-chips: CSS .suggest-chips styling', () => {
  it('styles.css defines .suggest-chips as a flex row', () => {
    const css = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');
    assert.ok(
      css.includes('.suggest-chips'),
      'styles.css must define .suggest-chips'
    );
    // Verify it's a flex container (the chip row layout).
    const match = /\.suggest-chips\s*\{([^}]*)\}/.exec(css);
    assert.ok(match, '.suggest-chips rule not found in styles.css');
    assert.ok(
      match[1].includes('display: flex'),
      '.suggest-chips must be display: flex'
    );
  });
});
