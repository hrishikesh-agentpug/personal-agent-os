/**
 * Display-strip twin tests (2026-10-04 assert-leak follow-up):
 * `stripInternalLogLines` + `stripTitleEcho` are ported VERBATIM into
 * public/share.js (the inline-markdown port precedent), so the SAME cases run
 * against BOTH files — a fix that lands in one and not the other fails here by
 * construction. Each source is also pinned at its WIRING sites: a removed
 * strip call turns this file red even though the ported function itself is
 * intact (the discrimination the can-fail proof leans on).
 *
 * APP_JS / SHARE_JS env vars point the source reader at different files
 * (mutation-style proofs), inert otherwise. Node runs each test file in its
 * own subprocess, so a set APP_JS/SHARE_JS cannot bleed into sibling files.
 */

import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function srcPath(which: 'app' | 'share'): string {
  const env = which === 'app' ? process.env.APP_JS : process.env.SHARE_JS;
  return env
    ? resolve(PKG_ROOT, env)
    : join(PKG_ROOT, 'public', which === 'app' ? 'app.js' : 'share.js');
}

/** Extract [functionName, …next top-level `function`) — the function source.
 *  Asserts the anchor resolved: a rename surfaces as a clear failure here,
 *  never a silently-empty slice. */
function sliceFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `${name} not found in source`);
  const rest = src.slice(start);
  const m = /\nfunction \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

/** A top-level `function name(...)`'s source, up to the next top-level
 *  declaration (the comparison-renderer idiom). */
function functionSource(src: string, name: string): string {
  const start = src.indexOf('\nfunction ' + name + '(');
  assert.notEqual(start, -1, `source must declare function ${name}`);
  const rest = src.slice(start + 1);
  const next = rest.slice(1).search(/\n(function |const |\/\*\*)/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** Eval the two ported strip functions — both pure (no DOM, no consts), so a
 *  bare factory with no stubs is enough. */
function stripFns(src: string) {
  const slice = sliceFn(src, 'stripInternalLogLines') + sliceFn(src, 'stripTitleEcho');
  const factory = new Function(
    `${slice}\n; return { stripInternalLogLines, stripTitleEcho };`
  );
  return factory() as {
    stripInternalLogLines: (t: unknown) => string;
    stripTitleEcho: (recap: unknown, title: unknown) => string;
  };
}

const SOURCES: Array<{ label: string; which: 'app' | 'share' }> = [
  { label: 'public/app.js', which: 'app' },
  { label: 'public/share.js', which: 'share' },
];

for (const srcInfo of SOURCES) {
  describe(`display strip (leading [pa assert] + title echo) — ${srcInfo.label}`, () => {
    // Sliced per-test, not at describe-collection time (the inline-links
    // gotcha): a source that cannot yield the functions must fail the
    // INDIVIDUAL tests, never leave node --test exit 0.
    const fns = () => stripFns(readFileSync(srcPath(srcInfo.which), 'utf8'));

    it('drops the leading [pa assert] line(s), plus the blank lines that follow', () => {
      const { stripInternalLogLines } = fns();
      assert.equal(
        stripInternalLogLines('[pa assert] emails.json listed=58\n\n*Mail Brief — body*'),
        '*Mail Brief — body*'
      );
      assert.equal(stripInternalLogLines('[pa assert] a=1\n[pa assert] b=2\n\nReal'), 'Real');
      assert.equal(stripInternalLogLines('[pa assert] a=1\nContent next'), 'Content next');
    });

    it('an assert NOT at the start is content and survives', () => {
      const { stripInternalLogLines } = fns();
      assert.equal(stripInternalLogLines('Real first\n[pa assert] mid'), 'Real first\n[pa assert] mid');
      assert.equal(stripInternalLogLines('leading [pa assert] word only'), 'leading [pa assert] word only');
    });

    it('an all-assert summary strips to empty; empty/null stay empty', () => {
      const { stripInternalLogLines } = fns();
      assert.equal(stripInternalLogLines('[pa assert] only=1'), '');
      assert.equal(stripInternalLogLines(''), '');
      assert.equal(stripInternalLogLines(null), '');
    });

    it('a repeated title echo is dropped from a derived recap', () => {
      const { stripTitleEcho } = fns();
      assert.equal(
        stripTitleEcho('Nightly review · 3 Oct What happened overnight', 'Nightly review · 3 Oct'),
        'What happened overnight'
      );
    });

    it('a <3-word title never strips (a tiny title cannot swallow a recap)', () => {
      const { stripTitleEcho } = fns();
      assert.equal(stripTitleEcho('Some answer text here', 'Short title'), 'Some answer text here');
    });

    it('a mid-word continuation after the title prefix is not an echo', () => {
      const { stripTitleEcho } = fns();
      assert.equal(
        stripTitleEcho('Weekly digest of mailbox rules', 'Weekly digest of mail'),
        'Weekly digest of mailbox rules'
      );
    });

    it('strips :::img marker lines from lead/estimation (next to raw-html strip)', () => {
      const { stripInternalLogLines } = fns();
      assert.equal(stripInternalLogLines('Before\n:::img photo.jpg\nAfter'), 'Before After');
      assert.equal(stripInternalLogLines(':::img photo.jpg\nOnly this'), 'Only this');
      assert.equal(stripInternalLogLines('Start\n:::img a.jpg\n:::img b.jpg\nEnd'), 'Start End');
    });

    it('wires the strip into the raw result_summary reads (removal fails here)', () => {
      const src = readFileSync(srcPath(srcInfo.which), 'utf8');
      if (srcInfo.which === 'share') {
        assert.ok(
          src.includes('splitAnswerBlocks(stripProducerLogLines(task.result_summary))'),
          'shareTieredNodes must strip before splitting blocks (producer strip — markers stay reachable)'
        );
        assert.ok(
          src.includes('const summary = stripProducerLogLines(task.result_summary);'),
          'renderTurn must read result_summary through the producer strip'
        );
        assert.ok(
          src.includes('stripTitleEcho(rawRecap, setTitle)'),
          'the raw recap fallback must echo-strip under a set title'
        );
      } else {
        const body = functionSource(src, 'maybeNotify');
        assert.ok(
          body.includes('plainAnswerSnippet(stripInternalLogLines(c.result_summary))'),
          'the failed toast body must strip before flattening'
        );
        assert.ok(
          body.includes("firstSentence(stripInternalLogLines(c.result_summary) || 'Ready.')"),
          'the done toast body must strip before firstSentence'
        );
      }
    });
  });
}

// ------------------------------------------------- full-render strip seam --

describe('full-render strip seam (2026-10-30, vi-0cdb971e0153)', () => {
  const src = readFileSync(srcPath('app'), 'utf8');

  /** The producer-only strip — the pre-:::img lane stripInternalLogLines,
   *  restored under its own name for the FULL-ANSWER render path. */
  function producerFns() {
    const slice = sliceFn(src, 'stripProducerLogLines');
    return new Function(`${slice}\n; return { stripProducerLogLines };`)() as {
      stripProducerLogLines: (t: unknown) => string;
    };
  }

  it('stripProducerLogLines keeps :::img markers and the newline structure', () => {
    const { stripProducerLogLines } = producerFns();
    const answer = '### 1) Wakefit\n\n:::img wakefit.jpg\n\n**₹1,197** — the pick.\n\n| A | B |\n|---|---|\n| 1 | 2 |';
    const out = stripProducerLogLines(answer);
    assert.equal(out, answer, 'an answer without producer lines must pass through byte-identical');
  });

  it('stripProducerLogLines still drops leading [pa assert] lines', () => {
    const { stripProducerLogLines } = producerFns();
    assert.equal(stripProducerLogLines('[pa assert] a=1\n\n:::img x.jpg\n\nBody'), ':::img x.jpg\n\nBody');
    assert.equal(stripProducerLogLines('[pa assert] a=1\n[pa assert] b=2\n\nReal'), 'Real');
  });

  it('stripInternalLogLines stays the snippet twin: strips :::img and collapses', () => {
    const { stripInternalLogLines } = stripFns(src);
    assert.equal(stripInternalLogLines('Before\n:::img photo.jpg\nAfter'), 'Before After');
  });

  it('answerRegionParts renders from the producer strip, not the snippet strip', () => {
    const body = functionSource(src, 'answerRegionParts');
    assert.ok(
      body.includes('stripProducerLogLines(task.result_summary)'),
      'the full-answer render must keep :::img markers reachable'
    );
    assert.ok(
      !body.includes('stripInternalLogLines'),
      'the full-answer render must never run the snippet strip'
    );
  });
});
