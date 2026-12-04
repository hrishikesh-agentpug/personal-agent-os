/**
 * Answer-turn Copy label (feedback vi-bbe47c8dd244, 2026-11-13): the copy
 * control under every answered turn is icon-only and was missed on the phone;
 * the turn's control now carries a visible "Copy"/"Copied" label beside the
 * glyph while the per-code-block control stays icon-only. Source-contract
 * pins (the shell-version-header idiom). APP_JS / SW_JS env vars point the
 * reader at different files for the discrimination proof — the saved pre-fix
 * copies in scratch/ must FAIL this suite; the real files pass. Node runs
 * each test file in its own subprocess, so a set env cannot bleed sideways.
 */

import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function src(rel: string, env?: string): string {
  return readFileSync(env ? resolve(PKG_ROOT, env) : join(PKG_ROOT, rel), 'utf8');
}

describe('answer-turn Copy control carries a visible label (vi-bbe47c8dd244)', () => {
  const app = src('public/app.js', process.env.APP_JS);
  const sw = src('public/sw.js', process.env.SW_JS);

  it('copyAnswerButton takes withText and renders visible Copy / Copied spans', () => {
    assert.ok(app.includes('function copyAnswerButton(text, label, withText) {'),
      'copyAnswerButton signature must carry the withText param');
    assert.ok(app.includes("h('span', { class: 'copy-label' }, 'Copy')"),
      'the labeled control renders a visible Copy span (icon and success states both)');
    assert.ok(app.includes("h('span', { class: 'copy-label' }, 'Copied')"),
      'the success state keeps the label, swapping it to Copied');
    assert.ok(app.includes('function copyAnswerText(text, button, restore, copiedChildren) {'),
      'copyAnswerText accepts the copiedChildren success-state children');
    assert.ok(app.includes("button.replaceChildren(...(copiedChildren || [checkIcon(16, 'currentColor')]));"),
      'the default icon-only success state is unchanged (spread of copiedChildren fallback)');
    assert.ok(app.includes("class: withText ? 'linkish with-icon copy-answer' : 'linkish icon-btn copy-answer',"),
      'the labeled variant drops icon-btn (44px lone-glyph centering) for the existing with-icon layout');
  });

  it('the answer TURN passes withText; the code-block control stays icon-only', () => {
    assert.ok(app.includes("const turnActs = task.result_summary ? [copyAnswerButton(task.result_summary, 'Copy this answer', true)] : [];"),
      'the turn act-row copy control is the labeled one');
    assert.ok(app.includes('nodes.push(copyAnswerButton(block.code, \'Copy this code\'));'),
      'the code-block copy control keeps its icon-only call (no third arg)');
  });

  it('shell version parity with exactly one changelog line for this bump', () => {
    const v = /^const SHELL_VERSION = 'v(\d+)';$/m.exec(app);
    const c = /^const SHELL_CACHE = 'voice-inbox-shell-v(\d+)';$/m.exec(sw);
    assert.ok(v && c, 'SHELL_VERSION / SHELL_CACHE lines resolve');
    assert.equal(v![1], c![1], 'app.js and sw.js versions must match');
    assert.equal((sw.match(new RegExp(`^// v${v![1]}:`, 'gm')) || []).length, 1,
      'exactly one changelog line for the current shell version');
  });
});
