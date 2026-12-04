/**
 * Draft panel copy (feedback vi-ee73e9e0c6e4, 2026-11-13): a `---`-delimited
 * paste-ready region of an answer renders as a boxed panel whose Copy button
 * copies ONLY that region's raw source, verbatim. Behavioural pins on the real
 * answer-shapes module + source-contract pins (APP_JS / SW_JS / SHAPES_JS /
 * SHARE_JS / STYLES_CSS env vars point the reader at the saved pre-fix copies
 * in scratch/ — those MUST fail this suite; the real files pass).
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

// --- loader (the answer-shapes.test.ts idiom: DOM-free classic script via
// new Function, source read from disk; SHAPES_JS lets the can-fail proof run
// this half against a saved pre-fix copy) -------------------------------------

function loadShapes(): Record<string, any> {
  const shapeSrc = src('public/answer-shapes.js', process.env.SHAPES_JS);
  // Shadow the DOM globals to undefined: the layer must run with none of them.
  const factory = new Function(
    'document', 'window', 'localStorage',
    shapeSrc + '\n; return { splitAnswerBlocks, classifyBlock, looksStructured, shapeFingerprint, stripAnswerMarkers, answerWordCount, estimateAnswerLines, answerLead, answerTier, rawHtmlFrameDocument, rawHtmlFrameSrc, RAW_FRAME_CSP, RAW_FRAME_BASE_CSS, RAW_HTML_ESTIMATE_LINES, RAW_ROUTE_MAX_ENCODED };'
  );
  return factory(undefined, undefined, undefined);
}

const shapes = loadShapes();

describe('draft block: split and estimate (vi-ee73e9e0c6e4)', () => {
  it('a paired-rule region becomes one draft block with verbatim raw', () => {
    const blocks = shapes.splitAnswerBlocks(
      '### Header\n\n---\nmessage *part* one\n\nmessage two\n---\ntail notes');
    assert.deepEqual(blocks, [
      { kind: 'text', text: '### Header' },
      { kind: 'draft', raw: 'message *part* one\n\nmessage two' },
      { kind: 'text', text: 'tail notes' },
    ]);
  });

  it('an unpaired rule and a blank region stay ordinary text', () => {
    const unpaired = shapes.splitAnswerBlocks('a\n\n---\n\nb');
    assert.ok(unpaired.every((b) => b.kind === 'text'), 'no draft without a closing rule');
    assert.ok(unpaired.some((b) => (b as { text?: string }).text === '---'), 'the lone rule survives as text');
    const blank = shapes.splitAnswerBlocks('---\n\n---');
    assert.ok(blank.every((b) => b.kind === 'text'), 'a blank region is not a draft');
  });

  it('rules inside a code fence are code, never draft delimiters', () => {
    const blocks = shapes.splitAnswerBlocks('```\n---\nnot a draft\n---\n```');
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]!.kind, 'code');
  });

  it('estimateAnswerLines counts a draft without throwing', () => {
    const n = shapes.estimateAnswerLines('---\nline one\nline two\n---');
    assert.ok(n > 0, 'draft region estimates to a positive line count');
  });
});

describe('draft panel: renderer and delivery pins (vi-ee73e9e0c6e4)', () => {
  const app = src('public/app.js', process.env.APP_JS);
  const sw = src('public/sw.js', process.env.SW_JS);
  const shapeSrc = src('public/answer-shapes.js', process.env.SHAPES_JS);
  const share = src('public/share.js', process.env.SHARE_JS);
  const styles = src('public/styles.css', process.env.STYLES_CSS);

  it('app.js renders the draft panel with its own labeled Copy control', () => {
    assert.ok(app.includes('function renderDraftBlock(block, nodes, depth, taskId) {'),
      'renderDraftBlock exists with the component signature');
    assert.ok(app.includes("h('div', { class: 'answer-draft-head' },"),
      'the panel carries a head row for the control');
    assert.ok(app.includes("copyAnswerButton(block.raw, 'Copy this message', true)"),
      'the panel control copies the RAW region text, labeled');
    assert.ok(app.includes('draft: renderDraftBlock,'),
      'ANSWER_COMPONENTS dispatches the draft kind');
    assert.ok(app.includes("block.kind === 'attach-image' || block.kind === 'draft') {"),
      'renderBlocks routes the draft kind through ANSWER_COMPONENTS');
    assert.ok(app.includes("el.classList.contains('answer-draft')"),
      'the annotation walker skips the panel container');
  });

  it('answer-shapes.js carries the draft kind in split and estimate', () => {
    assert.ok(shapeSrc.includes("blocks.push({ kind: 'draft', raw: inner });"),
      'split emits the draft block');
    assert.ok(shapeSrc.includes("if (block.kind === 'draft') {"),
      'estimate handles the draft kind before the text path');
  });

  it('share.js renders the panel without crashing and without a copy control', () => {
    assert.ok(share.includes("block.kind === 'draft'"),
      'renderShareBlocks handles the draft kind');
    assert.ok(share.includes("class: 'answer-draft'"),
      'the share view renders the same panel class');
    assert.ok(!share.includes('Copy this message'),
      'no copy control twin on the public share page');
  });

  it('the panel style uses theme tokens only', () => {
    assert.ok(styles.includes('.answer-draft {'));
    assert.ok(/\.answer-draft \{[^}]*var\(--ring\)/.test(styles), 'border token');
    assert.ok(/\.answer-draft \{[^}]*var\(--raised\)/.test(styles), 'background token');
    assert.ok(!/\.answer-draft \{[^}]*#[0-9a-fA-F]{3,8}/.test(styles), 'no hard-coded colour');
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
