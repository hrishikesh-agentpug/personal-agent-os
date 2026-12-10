/**
 * Mixed compose — voice takes recorded inside the composer alongside text
 * and attachments (WP4, 2026-10-17 annotate wave; unified into openComposer
 * 2026-10-24). Source pins on public/app.js in the comparison-renderer idiom.
 *
 * The composer recorder IS the shared capture stack now: openComposer's
 * startTake seeds the ONE `state.capture` object and hands the device work to
 * startCapture, and finalizeCapture stages the finished take into
 * composer.items. These pins hold that boundary:
 *   - createTask carries `audioName` so a .wav reply is not misnamed .webm.
 *   - the send gate admits recording-only sends (a live take enables Send).
 *   - the mic toggle stops a running take and never starts a second one.
 *   - the whole file has exactly the five `state.capture` assignment sites the
 *     capture stack owns, and the one truthy site is startTake's seed.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

/** A top-level `function <name>(` (or `async function`) through the first column-0 `}`. */
function sliceFn(src: string, name: string): string {
  const plain = src.indexOf(`\nfunction ${name}(`);
  const asyncAt = src.indexOf(`\nasync function ${name}(`);
  const at = plain !== -1 ? plain : asyncAt;
  assert.notEqual(at, -1, `function ${name} not found in public/app.js`);
  const end = src.indexOf('\n}', at + 1);
  assert.notEqual(end, -1, `function ${name} has no closing brace`);
  return src.slice(at + 1, end + 2);
}

describe('mixed compose: createTask carries the audio name (WP4)', () => {
  const create = sliceFn(APP_SRC, 'createTask');

  it('audioName is in the destructured opts', () => {
    assert.match(APP_SRC, /\nasync function createTask\(\{ text, blob, files, audioName, continuesTaskId, steer, intent, feedbackAbout, modelSelect, forkOf, forkTitle \}\) \{/,
      'createTask must accept audioName alongside the other multipart opts (forkOf/forkTitle appended 2026-12-07)');
  });

  it('the FormData audio append falls back to task.webm only when unnamed', () => {
    assert.ok(create.includes(`fd.append('audio', blob, audioName || 'task.webm');`),
      "the audio append must use audioName, defaulting to 'task.webm' — an annotation reply's stitched WAV must not be misnamed");
  });
});

describe('mixed compose: the composer recorder (WP4; unified composer 2026-10-24)', () => {
  const sheet = sliceFn(APP_SRC, 'openComposer');

  it('the send gate admits a recording-only send', () => {
    assert.ok(sheet.includes('composer.items.length > 0 || !!field.value.trim() || !!state.capture'),
      'Send must proceed on staged parts OR field text OR a live recording (!!state.capture)');
    assert.ok(sheet.includes('sendBtn.disabled = !any;'),
      'Send disables only when there is genuinely nothing to send');
  });

  it('the take rides the shared capture stack — state.capture seeded inside startTake', () => {
    assert.match(sheet, /function startTake\(\) \{\s*if \(state\.capture\) return;/,
      'startTake refuses a second take — one live capture at a time');
    assert.match(sheet, /state\.capture = \{/,
      'startTake seeds state.capture — the capture stack IS the composer recorder');
    assert.match(sheet, /steer: composer\.steer,/,
      'the take carries the composer-resolved steer into the capture');
    assert.match(sheet, /startCapture\(\);/,
      'startTake hands the device capture to the shared startCapture');
  });

  it('the mic toggle keeps a live capture honest and gates on support', () => {
    assert.match(sheet, /if \(state\.capture\) stopCapture\(false\); else startTake\(\);/,
      'a second mic tap stops-and-keeps the running take instead of stacking');
    assert.match(APP_SRC, /function startCapture\(\)[\s\S]*?typeof MediaRecorder === 'undefined'/,
      'startCapture gates on MediaRecorder support');
    assert.match(APP_SRC, /navigator\.mediaDevices\.getUserMedia/,
      'the capture stack gates on getUserMedia availability');
  });
});

describe('mixed compose: the recording chip is live feedback (fix pass F4)', () => {
  const sheet = sliceFn(APP_SRC, 'openComposer');

  it('the take chip is visible from the FIRST frame of the recording, ticking', () => {
    const startAt = sheet.indexOf('function startTake()');
    assert.notEqual(startAt, -1, 'startTake must exist inside openComposer');
    const showAt = sheet.indexOf('takeChip.hidden = false;', startAt);
    const kickAt = sheet.indexOf('startCapture();', startAt);
    assert.ok(showAt !== -1 && showAt < kickAt,
      'takeChip must unhide in the start path before startCapture — an invisible ticking span is no feedback');
    assert.equal(/takeChip\.hidden = true/.test(sheet.slice(startAt, showAt)), false,
      'nothing between the take start and the unhide may hide the chip');
    assert.ok(sheet.includes(`id: 'sheet-timer'`),
      "the live take keeps the ticking '0:00' timer (updateSheetTimer's target)");
  });

  it('the chip X over an ACTIVE take discards it; after stop it removes the staged part', () => {
    assert.match(sheet, /onclick: \(\) => \{ if \(state\.capture\) stopCapture\(true\); \}/,
      'the live take chip discards through stopCapture(true)');
    assert.ok(sheet.includes("'aria-label': 'Discard the recording'"),
      'the X says Discard while the take is live');
    assert.match(sheet, /pillX\('Remove this recording', \(\) => \{ stopTakePreview\(\); removeItem\(i\); \}\)/,
      'a staged take\'s X removes the part — the take is no longer live');
    const fin = sliceFn(APP_SRC, 'finalizeCapture');
    assert.match(fin, /composer\.items\.push\(\{ kind: 'voice', blob/,
      'a finished take stages as a removable composer part');
  });
});

describe('mixed compose: the state.capture boundary is unchanged', () => {
  it('the whole file has exactly the capture stack\'s assignment sites', () => {
    const assignments = APP_SRC.match(/state\.capture\s*=/g) ?? [];
    assert.equal(assignments.length, 5,
      `expected the 5 capture-stack assignment sites (1 start + 4 clears), saw ${assignments.length} — ` +
      'a new one outside the capture stack (e.g. in a second recorder) breaks the finalizeCapture funnel');
    const starts = APP_SRC.match(/state\.capture\s*=\s*\{/g) ?? [];
    assert.equal(starts.length, 1,
      'exactly ONE truthy state.capture assignment may exist (startTake inside openComposer)');
    assert.ok(sliceFn(APP_SRC, 'openComposer').includes('state.capture = {'),
      'that one start belongs to the composer\'s startTake');
  });
});
