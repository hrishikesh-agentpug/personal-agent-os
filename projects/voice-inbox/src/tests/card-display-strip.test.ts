/**
 * Card-level display fixes (2026-10-03): leading producer `[pa assert]` lines
 * never reach an operator surface, the derived recap drops a repeated title
 * echo, and the thread head carries a conversation-level feedback flag.
 *
 * Executes the REAL function sources sliced from public/app.js (the
 * structured-answer.test.ts idiom — a partial extraction would test a copy,
 * not the app, so each slice asserts its anchors resolved).
 *
 * Discrimination: the strip tests FAIL if `stripInternalLogLines` is removed
 * from `conversationLines` (the assert leaks into the recap) AND if it is ever
 * widened past the start (the mid-text assert must SURVIVE).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

/** Extract [functionName, …next top-level `function`) from public/app.js. */
function sliceFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `${name} not found in public/app.js`);
  const rest = src.slice(start);
  const m = /\nfunction \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

interface FakeEl { tag: string; attrs: Record<string, unknown>; children: unknown[] }
function makeH() {
  return (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl =>
    ({ tag, attrs: attrs ?? {}, children: children.flat(Infinity) });
}

/** The real conversationLines + its whole derivation chain, sliced and executed. */
function conversationLinesFns() {
  const slice =
    sliceFn(APP_SRC, 'stripInternalLogLines') +
    sliceFn(APP_SRC, 'firstSentence') +
    sliceFn(APP_SRC, 'paragraphs') +
    sliceFn(APP_SRC, 'findEnumerators') +
    sliceFn(APP_SRC, 'splitList') +
    sliceFn(APP_SRC, 'lineDashSplit') +
    sliceFn(APP_SRC, 'stripInlineMarkers') +
    sliceFn(APP_SRC, 'plainAnswerSnippet') +
    sliceFn(APP_SRC, 'plainParagraphText') +
    sliceFn(APP_SRC, 'conversationLines') +
    sliceFn(APP_SRC, 'stripLead') +
    sliceFn(APP_SRC, 'stripTitleEcho');
  for (const name of ['stripInternalLogLines', 'plainAnswerSnippet', 'conversationLines', 'stripLead', 'stripTitleEcho']) {
    assert.ok(slice.includes(`function ${name}(`), `slice missing ${name}`);
  }
  const factory = new Function('conversationNeedsYou',
    `${slice}\n; return { stripInternalLogLines, plainAnswerSnippet, conversationLines };`);
  return factory(() => false) as {
    stripInternalLogLines: (t: unknown) => string;
    plainAnswerSnippet: (t: string) => string;
    conversationLines: (c: Record<string, unknown>) => { title: string; recap: string; nextAction: string };
  };
}

describe('stripInternalLogLines — leading producer assert lines only', () => {
  const api = conversationLinesFns();

  it('drops consecutive leading [pa assert] lines plus the blank lines after them', () => {
    assert.equal(api.stripInternalLogLines('[pa assert] emails.json listed=58\n\n*Mail Brief — body*'), '*Mail Brief — body*');
    assert.equal(api.stripInternalLogLines('[pa assert] a=1\n[pa assert] b=2\n\nReal'), 'Real');
    assert.equal(api.stripInternalLogLines('[pa assert] a=1\nContent next'), 'Content next');
  });

  it('returns the input unchanged when it does not START with an assert line', () => {
    assert.equal(api.stripInternalLogLines('Real first\n[pa assert] mid'), 'Real first\n[pa assert] mid');
    assert.equal(api.stripInternalLogLines('leading [pa assert] word only'), 'leading [pa assert] word only');
  });

  it('an all-assert input strips to empty; null/empty stay empty', () => {
    assert.equal(api.stripInternalLogLines('[pa assert] only=1'), '');
    assert.equal(api.stripInternalLogLines(''), '');
    assert.equal(api.stripInternalLogLines(null), '');
  });
});

describe('conversationLines — strip + title-echo dedup on the DERIVED recap', () => {
  const api = conversationLinesFns();

  it('a leading assert never reaches the recap, and a set-title echo is dropped (the live defect)', () => {
    const lines = api.conversationLines({
      conversation_id: 'vi-1',
      title: 'Nightly review · 3 Oct',
      result_summary: '[pa assert] emails.json listed=3\n\nNightly review · 3 Oct What happened tonight\n\n- item one\n- item two',
      pending_input_count: 0,
    });
    assert.equal(lines.recap, 'What happened tonight item one; item two');
    assert.ok(!lines.recap.includes('[pa assert]'), `assert leaked into recap: ${lines.recap}`);
  });

  it('a 5-word-plus title strips its first-5-word prefix (the Tarlo defect shape)', () => {
    const lines = api.conversationLines({
      conversation_id: 'vi-2',
      title: 'Tarlo invoice · September 2026 — needs your figures',
      result_summary: 'Tarlo invoice · September 2026 — held, awaiting your figures',
      pending_input_count: 0,
    });
    assert.equal(lines.recap, 'held, awaiting your figures');
  });

  it('a worker-set recap is shown as-is — never stripped, never echo-deduped', () => {
    const lines = api.conversationLines({
      conversation_id: 'vi-3',
      title: 'Nightly review · 3 Oct',
      recap: 'Nightly review · 3 Oct as the worker wrote it',
      result_summary: '[pa assert] emails.json listed=3\n\nNightly review · 3 Oct body',
      pending_input_count: 0,
    });
    assert.equal(lines.recap, 'Nightly review · 3 Oct as the worker wrote it');
  });

  it('strip-only-at-start: an assert NOT on line 1 is content and SURVIVES (discrimination proof)', () => {
    const lines = api.conversationLines({
      conversation_id: 'vi-4',
      title: 'Mid assert probe',
      result_summary: 'Real content first.\n\n[pa assert] emails.json listed=3',
      pending_input_count: 0,
    });
    assert.ok(lines.recap.startsWith('Real content first.'), `recap lost its head: ${lines.recap}`);
    assert.ok(lines.recap.includes('[pa assert] emails.json listed=3'),
      `a mid-text assert was stripped — the strip must be start-only: ${lines.recap}`);
  });

  it('a title shorter than 3 words never strips (a tiny title cannot swallow a recap)', () => {
    const lines = api.conversationLines({
      conversation_id: 'vi-5',
      title: 'Nightly review',
      result_summary: 'Nightly review of the inbox',
      pending_input_count: 0,
    });
    assert.equal(lines.recap, 'Nightly review of the inbox');
  });

  it('an all-assert summary leaves NO recap line (empty fallback)', () => {
    const lines = api.conversationLines({
      conversation_id: 'vi-6',
      title: 'A title long enough here',
      result_summary: '[pa assert] emails.json listed=3',
      pending_input_count: 0,
    });
    assert.equal(lines.recap, '');
  });
});

describe('conversationFeedbackButton — the thread mirrors the list sheet target', () => {
  const start = APP_SRC.indexOf('function conversationFeedbackButton(');
  assert.ok(start !== -1, 'app.js must declare conversationFeedbackButton');
  const slice = sliceFn(APP_SRC, 'conversationFeedbackButton');

  const captured: Array<Record<string, unknown>> = [];
  const openFeedbackSheet = (arg: Record<string, unknown>) => { captured.push(arg); };
  const factory = new Function('h', 'flagIcon', 'conversationLines', 'openFeedbackSheet',
    `${slice}\n; return conversationFeedbackButton;`);
  const conversationFeedbackButton = factory(
    makeH(),
    () => ({ tag: 'svg' }),
    (c: { title: string }) => ({ title: c.title }),
    openFeedbackSheet,
  ) as (c: Record<string, unknown>) => FakeEl;

  it('renders the quiet flag idiom with the conversation-scoped label', () => {
    const btn = conversationFeedbackButton({ conversation_id: 'vi-abc123def456', title: 'T' });
    assert.equal(btn.tag, 'button');
    assert.equal(btn.attrs.class, 'turn-fb');
    assert.equal(btn.attrs.type, 'button');
    assert.equal(btn.attrs['aria-label'], 'Give feedback on this conversation');
    assert.equal(btn.attrs.title, 'Give feedback on this conversation');
  });

  it('its sheet targets the conversation_id — identical to the list row-actions entry', () => {
    captured.length = 0;
    const btn = conversationFeedbackButton({ conversation_id: 'vi-abc123def456', title: 'T' });
    (btn.attrs.onclick as () => void)();
    assert.equal(captured.length, 1);
    assert.equal(captured[0].about, 'vi-abc123def456');
    assert.equal(captured[0].title, 'T');
  });

  it('renderConversationBody places the button in the summary head row', () => {
    const m = /\nfunction renderConversationBody\(/.exec(APP_SRC);
    assert.ok(m, 'app.js must declare renderConversationBody');
    const rest = APP_SRC.slice(m.index + 1);
    const next = /\nfunction \w+\(/.exec(rest.slice(1));
    const body = next ? rest.slice(0, 1 + next.index) : rest;
    assert.ok(body.includes('conversationFeedbackButton(conv)'),
      'the thread summary head must carry the conversation-level feedback button');
    assert.ok(body.includes("class: 'row-head-state'"),
      'the button must sit beside the state chip in the row head');
  });
});
