/**
 * Compact floating recording bar (2026-10-17 cap-bar redesign, shell v146).
 *
 * The operator's requirement: tapping the mic no longer covers the whole page
 * with a full-screen sheet — a small bar docks above the footer, the page
 * behind stays visible and freely scrollable while recording. The capture
 * LIFECYCLE survived the 2026-10-24 unified composer (openComposer → startTake
 * → startCapture → the finalizeCapture exactly-once funnel → staging into
 * composer.parts, stopCapture(discard), MIN_CAPTURE_MS, wake lock, mic-failure
 * triage), so the pins here check the PRESENTATION switch and the lifecycle
 * seams the bar must keep intact.
 *
 * Source-pin idiom (steer-queue-ui / app-steer-default harness): slice the
 * REAL functions out of public/app.js, pin CSS on the real styles.css/sw.js
 * text.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const CSS_SRC = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');
const SW_SRC = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');

/** sliceFn + the async walk-back (steer-queue-ui harness rule 1). */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

/** The body of the `.cap-bar { ... }` declaration block in styles.css. */
function capBarCss(): string {
  const m = /\.cap-bar \{([^}]*)\}/.exec(CSS_SRC);
  assert.ok(m, '.cap-bar declaration block not found in public/styles.css');
  return m[1];
}

describe('capture bar: presentation', () => {
  it('the bar is a fixed floating element, not a full-screen container', () => {
    const css = capBarCss();
    assert.match(css, /position: fixed;/, 'the bar must be position: fixed (docked above the footer)');
    assert.doesNotMatch(css, /inset:\s*0/, 'the bar must not be a full-screen inset:0 container');
    assert.match(css, /z-index:\s*6;/, 'the bar sits at z-index 6 — the .ann-chip convention: above sticky headers (3)/footer (5), below the scrim (10)');
    // The scrim is z-index 10; the bar must stay below it.
    const scrimZ = Number(/\.scrim \{[^}]*z-index:\s*(\d+)/.exec(CSS_SRC)?.[1]);
    const barZ = Number(/z-index:\s*(\d+)/.exec(css)?.[1]);
    assert.ok(scrimZ > barZ, 'the scrim must outrank the bar');
  });

  it('the bar path renders no scrim and no modal sheet furniture', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.doesNotMatch(bar, /\bscrim\b/, 'no scrim element in the bar path — the page stays visible');
    assert.doesNotMatch(bar, /armSheetKeyboard\(/, 'the bar is not modal — no Escape-to-discard/Tab trap keyboard layer');
    assert.doesNotMatch(bar, /role: 'dialog'/, 'the bar is a region, not a modal dialog');
    assert.doesNotMatch(bar, /aria-modal/, 'no aria-modal on a non-modal bar');
    assert.match(bar, /sheetEl = h\('div', \{\s*\n?\s*class: 'cap-bar/, 'the bar lands in sheetEl so closeSheet() tears it down');
  });

  it('the bar path never engages a body scroll lock', () => {
    // No sheet today locks body scroll (the scrim blocked taps visually);
    // the bar redesign must not introduce one — scrolling anywhere, including
    // the conversation being read, must work with the bar on screen.
    assert.doesNotMatch(APP_SRC, /body\.style\.overflow/, 'no body overflow lock anywhere in app.js');
    assert.doesNotMatch(APP_SRC, /document\.body\.style\.(position|height)/, 'no body positioning lock in app.js');
    assert.doesNotMatch(capBarCss(), /touch-action:\s*none/, 'the bar must not confine touch gestures (the .sheet rule did) — page scroll works from the bar too');
    assert.doesNotMatch(sliceFn(APP_SRC, 'openComposer'), /document\.body\.style/, 'the bar builder never touches body styles');
  });

  it('the bar keeps the live ids updateSheetTimer and the nudge write to', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /id: 'sheet-timer'/, "the elapsed timer keeps id 'sheet-timer' (updateSheetTimer's target)");
    assert.match(bar, /id: 'sheet-nudge'/, "the nudge keeps id 'sheet-nudge' (the 25 min / 20 MB swap target)");
    assert.match(bar, /micMark\(/, 'the one mic mark rides the bar in its recording chip');
    assert.match(bar, /composer-chip-voice/, 'the live take chip/recording state is present');
    assert.doesNotMatch(bar, /id: 'sheet-wave'/, 'the waveform is retired from the compact bar (the chip carries the live feedback)');
  });

  it('attachment staging stays reachable and staged files ride the send', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /makeAttachmentStaging\(/, 'the bar still builds the shared attachment staging');
    assert.match(bar, /staging\.openFilePicker\(\)/, 'the attach control opens the existing staging picker');
    assert.match(bar, /sheetEl\.append\(\.\.\.Array\.from\(staging\.row\.children\)\)/,
      'the staged-chips row renders in the bar');
    // The composer send path: staged files ride composer.items into the ONE
    // createTask call (the submit funnel lives inside openComposer now).
    assert.match(bar, /const files = composer\.items\.filter\(\(i\) => i\.kind === 'file'\)\.map\(\(i\) => i\.file\)/,
      'stop-and-send still collects the staged files');
    assert.match(bar, /await createTask\(\{[\s\S]*?files,/,
      'the staged files ride the createTask send');
  });
});

describe('capture bar: lifecycle preserved', () => {
  it('the composer still opens the bar and starts the capture', () => {
    // beginCapture -> openComposer({record:true}): the mic entry points open
    // the ONE composer bar already recording; startTake seeds state.capture
    // and hands the device work to startCapture.
    const gesture = sliceFn(APP_SRC, 'wireCaptureGesture');
    assert.match(gesture, /openComposer\(\{[\s\S]*?record: true/, 'a mic tap opens the composer already recording');
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /if \(o\.record\) startTake\(\)/, 'the composer starts the take on record:true');
    assert.match(bar, /state\.capture = \{[\s\S]*?steer: composer\.steer/, 'startTake seeds the capture with the composer steer');
    assert.match(bar, /startCapture\(\);/, 'startTake hands the device capture to startCapture');
    assert.match(bar, /steer: steerable \? \(o\.steer \|\| replySteerMode\(o\.conv\)\) : undefined/,
      'the steer init stays replySteerMode-derived (never a hardcoded mode literal)');
  });

  it('stop-and-send funnels finalizeCapture → composer send; discard funnels stopCapture(true)', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /stopCapture\(false\)/, 'Stop & send marks intent and lets the recorder stop event finalize');
    assert.match(bar, /composer\.sendAfterStop = true/, 'the send flag rides the finalize funnel (send after stop)');
    assert.match(bar, /stopCapture\(true\)/, 'Discard drops the take through stopCapture(true)');
    const fin = sliceFn(APP_SRC, 'finalizeCapture');
    assert.match(fin, /MIN_CAPTURE_MS/, 'the too-short drop is still enforced');
    assert.match(fin, /composer\.items\.push\(\{ kind: 'voice'/, 'the finalized take stages into the composer parts');
    assert.match(fin, /sendAfter && composerUi\) composerUi\.sendNow\(\)/,
      'the send path still runs the one funnel when send-after-stop was armed');
    const stop = sliceFn(APP_SRC, 'stopCapture');
    assert.match(stop, /cap\.discarded = !!discard;/, 'stopCapture keeps its discard semantics');
    assert.match(sliceFn(APP_SRC, 'startCapture'), /finalizeCapture\(\)/, 'the recorder stop/error events still funnel finalizeCapture exactly-once');
  });

  it('the stop label comes from recordingStopLabels — no hardcoded mode literal', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /recordingStopLabels\(/, 'the stop label derives from the shared table');
    assert.doesNotMatch(bar, /'Stop and queue'|'Stop and redirect'|'Stop and send'/,
      'no literal stop label may be hardcoded at the bar path');
  });
});

describe('capture bar: shell bump', () => {
  it('app.js SHELL_VERSION and sw.js SHELL_CACHE are the same new version', () => {
    const appV = /const SHELL_VERSION = 'v(\d+)'/.exec(APP_SRC)?.[1];
    const swV = /const SHELL_CACHE = 'voice-inbox-shell-v(\d+)'/.exec(SW_SRC)?.[1];
    assert.ok(appV && swV, 'both version markers must exist');
    assert.equal(appV, swV, 'shell parity between app.js and sw.js');
    // Parity only — no equality-on-frozen-version pin (2026-10-05 convention):
    // waves ride uncommitted predecessors, so a frozen number goes stale the
    // moment the next bump lands. Changelog-history matches below still prove
    // lines accumulate rather than get rewritten.
    assert.match(SW_SRC, /\/\/ v149: phone fixes/, 'the sw changelog names the wave');
    assert.match(SW_SRC, /\/\/ v148: select-and-mark-as-read/, 'the v148 changelog line stays as history');
  });
});
