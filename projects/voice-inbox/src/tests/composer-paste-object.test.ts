/**
 * Composer paste-objects + tap-to-preview; desktop split deselect (2026-11-06).
 *
 * Operator ask: pasted text becomes an object (text part) in the composer,
 * tap previews full text, staged voice chips play, and clicking the open
 * split conversation row closes it.
 *
 * Source-pin idiom EXACTLY like capture-bar.test.ts / desktop-split.test.ts:
 * slice real functions from public/app.js, pin CSS on real styles.css/sw.js text.
 * Every detector must FAIL on an inline known-bad fixture before trusting it
 * on the real bytes (desktop-split.test.ts header rule).
 */

import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function readPublic(name: string): string {
  const dir = process.env.THEME_PUBLIC ? resolve(PKG_ROOT, process.env.THEME_PUBLIC) : join(PKG_ROOT, 'public');
  return readFileSync(join(dir, name), 'utf8');
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function stripJsComments(js: string): string {
  return js
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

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

const APP_SRC = readPublic('app.js');
const CSS_SRC = readPublic('styles.css');
const SW_SRC = readPublic('sw.js');

// ============================================================================
// T1 paste-chips: openComposer slice contains a paste listener with preventDefault
// and composer.items.push({ kind: 'text'
// Known-bad fixture: same slice without the paste arm must fail the detector.
// ============================================================================
describe('T1 paste-chips: detector fails on known-bad fixture', () => {
  it('flags missing paste arm', () => {
    const real = sliceFn(APP_SRC, 'openComposer');
    // Real slice must have the paste arm
    assert.match(real, /field\.addEventListener\('paste'/, 'real openComposer has paste listener');
    assert.match(real, /paste[\s\S]*ev\.preventDefault\(\)/, 'real openComposer calls preventDefault in paste handler');
    assert.match(real, /composer\.items\.push\(\{ kind: 'text'/, 'real openComposer pushes text part');

    // Known-bad fixture: a minimal slice that has input and keydown but NO paste arm
    // This simulates the old code before the paste feature was added
    const bad = `function openComposer(opts) {
      const o = opts || {};
      const field = h('textarea', {});
      field.addEventListener('input', syncField);
      field.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); closeComposer(); }
      });
    }`;
    assert.doesNotMatch(bad, /field\.addEventListener\('paste'/, 'bad fixture lacks paste listener');
    assert.doesNotMatch(bad, /paste[\s\S]*ev\.preventDefault\(\)/, 'bad fixture lacks preventDefault in paste handler');
    assert.doesNotMatch(bad, /composer\.items\.push\(\{ kind: 'text'/, 'bad fixture lacks push');
  });
});

// ============================================================================
// T2 tap-previews: partChip text branch calls openTextPreview and no longer
// assigns field.value on tap; slice contains "Preview this text" label.
// ============================================================================
describe('T2 tap-previews: detector fails on known-bad fixture', () => {
  it('flags old edit-into-field behavior', () => {
    const real = sliceFn(APP_SRC, 'partChip');
    // Real slice must call openTextPreview with a callback (not direct field.value assignment)
    assert.match(real, /openTextPreview\(item,\s*\(\)\s*=>\s*\{/, 'real partChip calls openTextPreview with callback');
    assert.match(real, /Preview this text/, 'real partChip has Preview label');

    // Known-bad fixture: revert to old behavior
    const bad = real
      .replace(/openTextPreview\(item,\s*\(\)\s*=>\s*\{[\s\S]*?\}\)/, 'field.value = item.text')
      .replace(/Preview this text/g, 'Edit this note');
    assert.doesNotMatch(bad, /openTextPreview\(item,\s*\(\)\s*=>\s*\{/, 'bad fixture lacks openTextPreview callback');
    assert.match(bad, /field\.value\s*=/, 'bad fixture assigns field.value');
    assert.doesNotMatch(bad, /Preview this text/, 'bad fixture has old label');
  });
});

// ============================================================================
// T3 take-plays: partChip voice branch exposes playable body with
// "Play this recording" referencing item.blob, with stopTakePreview cleanup.
// ============================================================================
describe('T3 take-plays: detector fails on known-bad fixture', () => {
  it('flags missing play affordance', () => {
    const real = sliceFn(APP_SRC, 'partChip');
    // Real slice must have play button with Play label and item.blob
    assert.match(real, /Play this recording/, 'real partChip has Play label');
    assert.match(real, /item\.blob/, 'real partChip references item.blob');
    assert.match(real, /stopTakePreview\(\)/, 'real partChip calls stopTakePreview on remove');

    // Known-bad fixture: remove play button
    const bad = real
      .replace(/Play this recording/g, 'Remove this recording')
      .replace(/item\.blob/g, 'item.secs')
      .replace(/stopTakePreview\(\)/g, '');
    assert.doesNotMatch(bad, /Play this recording/, 'bad fixture lacks Play label');
    assert.doesNotMatch(bad, /item\.blob/, 'bad fixture lacks item.blob');
    assert.doesNotMatch(bad, /stopTakePreview\(\)/, 'bad fixture lacks stopTakePreview');
  });
});

// ============================================================================
// T4 split-deselect: conversationRow onclick carries isSplitViewport() +
// current-id guard branching to renderView('list') BEFORE navigate.
// ============================================================================
describe('T4 split-deselect: detector fails on known-bad fixture', () => {
  it('flags missing split-deselect guard', () => {
    const real = sliceFn(APP_SRC, 'conversationRow');
    // Real slice must have the guard
    assert.match(real, /isSplitViewport\(\).*conv\.conversation_id.*state\.conversationId/, 'real conversationRow has split guard');
    assert.match(real, /renderView\('list'\)/, 'real conversationRow calls renderView list');
    // The guard must be BEFORE navigate
    const guardIdx = real.indexOf('isSplitViewport()');
    const navIdx = real.indexOf('navigate(');
    assert.ok(guardIdx !== -1 && navIdx !== -1 && guardIdx < navIdx, 'guard appears before navigate');

    // Known-bad fixture: a minimal conversationRow onclick without the split guard
    const bad = `function conversationRow(conv) {
      const rowButton = h('button', {
        onclick: () => {
          if (state.selected !== null) { return; }
          navigate('conversation', conv.conversation_id);
        },
      });
      return h('div', {}, rowButton);
    }`;
    assert.doesNotMatch(bad, /isSplitViewport\(\).*conv\.conversation_id.*state\.conversationId/, 'bad fixture lacks split guard');
    assert.doesNotMatch(bad, /renderView\('list'\)/, 'bad fixture lacks renderView list call');
  });
});

// ============================================================================
// T5 preview-cleanup: closeComposer slice calls closeTextPreview and
// stopTakePreview first; openTextPreview does NOT reference closeSheet.
// ============================================================================
describe('T5 preview-cleanup: detector fails on known-bad fixture', () => {
  it('flags missing cleanup calls', () => {
    const realClose = sliceFn(APP_SRC, 'closeComposer');
    // Real closeComposer must call closeTextPreview and stopTakePreview FIRST
    assert.match(realClose, /closeTextPreview\(\)/, 'real closeComposer calls closeTextPreview');
    assert.match(realClose, /stopTakePreview\(\)/, 'real closeComposer calls stopTakePreview');
    // They must be the first statements after the comment
    const closeTextIdx = realClose.indexOf('closeTextPreview()');
    const stopTakeIdx = realClose.indexOf('stopTakePreview()');
    const hadDraftIdx = realClose.indexOf('hadDraft');
    assert.ok(closeTextIdx !== -1 && hadDraftIdx !== -1 && closeTextIdx < hadDraftIdx, 'closeTextPreview before hadDraft');
    assert.ok(stopTakeIdx !== -1 && hadDraftIdx !== -1 && stopTakeIdx < hadDraftIdx, 'stopTakePreview before hadDraft');

    // openTextPreview must not reference closeSheet
    const realOpen = sliceFn(APP_SRC, 'openTextPreview');
    assert.doesNotMatch(realOpen, /closeSheet/, 'openTextPreview does not reference closeSheet');

    // Known-bad fixture: remove cleanup calls
    const badClose = realClose
      .replace(/closeTextPreview\(\)/, '')
      .replace(/stopTakePreview\(\)/, '');
    assert.doesNotMatch(badClose, /closeTextPreview\(\)/, 'bad closeComposer lacks closeTextPreview');
    assert.doesNotMatch(badClose, /stopTakePreview\(\)/, 'bad closeComposer lacks stopTakePreview');
  });
});

// ============================================================================
// T6 CSS: styles.css contains .text-preview with pre-wrap, and NO <N>px
// border-radius literal inside the new block (reuse desktop-split P2 regex
// idiom scoped to the new rules).
// ============================================================================
describe('T6 CSS: detector fails on known-bad fixture', () => {
  it('P2 flags off-scale px border-radius in new .text-preview block', () => {
    // Reuse the desktop-split offScaleRadii detector but scope to .text-preview rules
    function offScaleRadiiInTextPreview(css: string): string[] {
      const out: string[] = [];
      const FLAT_RULE = /[^{}]+\{[^{}]*\}/g;
      for (const m of css.matchAll(FLAT_RULE)) {
        const rule = m[0];
        const sel = rule.slice(0, rule.indexOf('{')).trim();
        if (!sel.includes('.text-preview')) continue;
        for (const d of rule.matchAll(/border-radius:\s*([^;}]+)/g)) {
          const px = [...d[1].matchAll(/(\d+(?:\.\d+)?)px/g)].map((p) => p[1]);
          if (!px.length) continue; // tokens, 0-corners, percentages — no px literal
          // No allowlist for .text-preview — all px literals are off-scale here
          out.push(`${sel.slice(0, 60)} -> border-radius: ${d[1].trim().slice(0, 40)}`);
        }
      }
      return out;
    }

    const cssReal = stripCssComments(CSS_SRC);
    // Real CSS must have .text-preview with pre-wrap
    assert.match(cssReal, /\.text-preview\s*\{[\s\S]*?white-space:\s*pre-wrap/, 'real CSS has .text-preview with pre-wrap');
    // Real CSS must have NO off-scale px radii in .text-preview block
    const badReal = offScaleRadiiInTextPreview(cssReal);
    assert.deepEqual(badReal, [], `off-scale px radii in .text-preview: ${badReal.join(' | ')}`);

    // Known-bad fixture: add a px border-radius to .text-preview
    const badCss = '.text-preview { border-radius: 8px; white-space: pre-wrap; }';
    const bad = offScaleRadiiInTextPreview(badCss);
    assert.equal(bad.length, 1, 'bad fixture must flag px radius');
  });
});

// ============================================================================
// Shell bump verification (G3 gates)
// ============================================================================
describe('Shell bump: app.js and sw.js versions match', () => {
  it('SHELL_VERSION and SHELL_CACHE match', () => {
    const appV = /const SHELL_VERSION = 'v(\d+)'/.exec(APP_SRC)?.[1];
    const swV = /const SHELL_CACHE = 'voice-inbox-shell-v(\d+)'/.exec(SW_SRC)?.[1];
    assert.ok(appV && swV, 'both version markers must exist');
    assert.equal(appV, swV, 'shell parity between app.js and sw.js');
    // Changelog line present in both
    assert.match(APP_SRC, /\/\/ v202: composer paste-objects/, 'app.js changelog names v202 feature');
    assert.match(SW_SRC, /\/\/ v202: composer paste-objects/, 'sw.js changelog names v202 feature');
  });
});
// ============================================================================
// Cursor-style composer (2026-11-30): ONE field card holds the pill row; pills
// are always-visible ✕ with a 40px hit area; tokens only; chip-flash stays last.
// Behaviour (paste rule, labels, quotes) lives in composer-quote-note.test.ts.
// ============================================================================
describe('Cursor-style composer CSS + shell bump', () => {
  const css = stripCssComments(CSS_SRC);
  const block = (sel: string): string => {
    const m = new RegExp(`(?:^|\\})\\s*${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css);
    return m ? m[1]! : '';
  };

  it('the field card, pill and ✕ rules exist and use tokens only (no colour literals)', () => {
    for (const sel of ['.composer-card', '.composer-items', '.composer-chip', '.composer-chip .attach-chip-remove', '.composer-quote-menu', '.composer-quote-row']) {
      const body = block(sel);
      assert.ok(body, `${sel} rule exists`);
      assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|oklch\(/, `${sel} has no colour literal`);
    }
    assert.match(block('.composer-card'), /border-radius:\s*var\(--r-md\)/);
    assert.match(block('.composer-chip'), /border-radius:\s*var\(--r-sm\)/);
  });

  it('the ✕ is never hover-only and has a 40px hit area', () => {
    assert.doesNotMatch(css, /\.composer-chip[^{]*:hover[^{]*\{[^}]*(?:opacity|visibility|display)/, 'no hover-only reveal');
    assert.match(css, /\.composer-chip \.attach-chip-remove::after\s*\{[^}]*inset:\s*-10px/, '20px glyph + 2x10px = 40px hit area');
    // Known-bad fixture: a hover-only ✕ must trip the same detector.
    const bad = '.composer-chip:hover .attach-chip-remove { opacity: 1; }';
    assert.match(bad, /\.composer-chip[^{]*:hover[^{]*\{[^}]*(?:opacity|visibility|display)/, 'detector fires on hover-only fixture');
  });

  it('the field inside the card is borderless; .chip-flash is still the last rule', () => {
    assert.match(css, /\.composer-card \.composer-field\s*\{[^}]*border:\s*0/);
    const rules = [...css.matchAll(/(?:^|\})\s*([^{}@]+)\{/g)].map((m) => m[1]!.trim());
    assert.equal(rules[rules.length - 1], '.chip-flash');
  });

  it('the v281 changelog line is in sw.js and app.js/sw.js shell versions agree', () => {
    assert.match(SW_SRC, /\/\/ v281: the message composer looks like Cursor/);
    const sw = /voice-inbox-shell-(v\d+)/.exec(SW_SRC)?.[1];
    const app = /const SHELL_VERSION = '(v\d+)'/.exec(APP_SRC)?.[1];
    assert.ok(sw && Number(sw.slice(1)) >= 281, 'the shell is at v281 or later');
    assert.equal(app, sw, 'SHELL_VERSION parity');
  });
});
