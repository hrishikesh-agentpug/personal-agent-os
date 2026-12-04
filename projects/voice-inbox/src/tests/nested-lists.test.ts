/**
 * Nested answer-card list rendering + non-web markdown link tests (task
 * vi-695d2f20baa8, 2026-11-10): execute the REAL renderer sources — sliced
 * out of public/app.js and public/share.js against a stubbed h()/document —
 * and assert the node tree the renderers build (the inline-links.test.ts
 * comparison-renderer idiom). The share page carries a documented port of the
 * inline/link layer and mirrors the list/label-value render cases, so the
 * SAME cases run against BOTH files: a fix that lands in one and not the
 * other fails here by construction.
 *
 * APP_JS / SHARE_JS env vars point the source reader at different files —
 * used by the discrimination proof (the saved pre-fix copies in scratch/ must
 * FAIL this suite; the real files pass), inert otherwise. Node runs each test
 * file in its own subprocess, so a set APP_JS/SHARE_JS cannot bleed into
 * sibling files.
 */

import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

interface TestNode {
  tag?: string;
  attrs?: Record<string, unknown>;
  children?: unknown[];
  textNode?: boolean;
  text?: string;
}

function srcPath(which: 'app' | 'share'): string {
  const env = which === 'app' ? process.env.APP_JS : process.env.SHARE_JS;
  return env
    ? resolve(PKG_ROOT, env)
    : join(PKG_ROOT, 'public', which === 'app' ? 'app.js' : 'share.js');
}

/** Module-scope regex consts are NOT functions — slice the single line and
 *  assert it resolved: an empty slice would silently drop the pass. */
function sliceConst(src: string, name: string): string {
  const m = new RegExp(`^const ${name} = .+;$`, 'm').exec(src);
  assert.ok(m, `const ${name} not found in source`);
  return m[0];
}

/** Brace-matched function slice: `function name(` through its matching close
 *  brace. renderListBlock / renderLabelValueBlock / renderShareShape are NOT
 *  adjacent to the next top-level `function`, so inline-links.test.ts's
 *  next-function boundary would swallow thousands of intervening lines; these
 *  bodies contain no brace-bearing string or regex literal, so naive depth
 *  counting is exact for exactly these functions. */
function sliceFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `${name} not found in source`);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  assert.ok(end !== -1, `${name} slice did not close`);
  return src.slice(start, end + 1) + '\n';
}

/** Depth-first flatten over a RAW tree (children may be nested arrays — app.js
 *  passes `items.map(...)` as h's third arg, share.js spreads it). Helpers
 *  below flatten internally; never pass an already-flattened list back in. */
function flat(nodes: unknown, out: TestNode[] = []): TestNode[] {
  for (const n of Array.isArray(nodes) ? nodes : [nodes]) {
    if (Array.isArray(n)) { flat(n, out); continue; }
    if (typeof n === 'string') { out.push({ text: n }); continue; }
    const node = n as TestNode;
    if (!node || typeof node !== 'object') { out.push({ text: String(node) }); continue; }
    out.push(node);
    if (node.children) flat(node.children, out);
  }
  return out;
}

function anchorsOf(nodes: unknown): TestNode[] {
  return flat(nodes).filter((n) => n.tag === 'a');
}

function tagsOf(nodes: unknown, tag: string): TestNode[] {
  return flat(nodes).filter((n) => n.tag === tag);
}

function textOf(nodes: unknown): string {
  return flat(nodes)
    .filter((n) => !n.tag && typeof n.text === 'string')
    .map((n) => n.text)
    .join('');
}

const SOURCES: Array<{ label: string; which: 'app' | 'share' }> = [
  { label: 'public/app.js', which: 'app' },
  { label: 'public/share.js', which: 'share' },
];

for (const srcInfo of SOURCES) {
  describe(`nested answer-card rendering — ${srcInfo.label}`, () => {
    // Built per-test, not at describe-collection time: a source that cannot
    // yield the functions (the pre-fix copies in the discrimination proof)
    // must fail the INDIVIDUAL tests — a collection-time throw leaves the
    // node --test exit code at 0, which would make the proof inert.
    const fns = () => {
      const src = readFileSync(srcPath(srcInfo.which), 'utf8');
      const constLines = ['MARKDOWN_LINK_RE', 'EMPHASIS_RE'].map((n) => sliceConst(src, n));
      const fnNames = ['extractMarkdownLinks', 'extractLinks', 'splitEmphasis', 'parseInlineText', 'renderLines'];
      const h = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): TestNode => ({
        tag,
        attrs: attrs ?? {},
        children,
      });
      const document = { createTextNode: (t: string): TestNode => ({ textNode: true, text: t }) };
      let slice = [...constLines, ...fnNames.map((n) => sliceFn(src, n))].join('\n');
      const returns = ['extractMarkdownLinks', 'extractLinks', 'parseInlineText', 'renderLines'];
      if (srcInfo.which === 'app') {
        // linkTargetFor (app.js only) is a free identifier of parseInlineText's anchor sites.
        slice += '\n' + sliceFn(src, 'linkTargetFor') + '\n' + sliceFn(src, 'renderListBlock') + '\n' + sliceFn(src, 'renderLabelValueBlock');
        returns.push('renderListBlock', 'renderLabelValueBlock');
      } else {
        slice += '\n' + sliceFn(src, 'renderShareShape');
        returns.push('renderShareShape');
      }
      // Stubs for the renderers' free identifiers: an empty body never takes
      // the re-dispatch branches, so the stubs only need to exist.
      const factory = new Function(
        'h', 'document', 'location', 'renderBlocks', 'splitAnswerBlocks', 'renderShareBlocks', 'ANSWER_MAX_DEPTH', 'SHARE_ANSWER_MAX_DEPTH',
        `${slice}\n; return { ${returns.join(', ')} };`
      );
      // location stub: linkTargetFor compares a link's origin with the page origin.
      const location = { href: 'https://app.example.test/', origin: 'https://app.example.test' };
      return factory(h, document, location, () => [], () => [], () => {}, 2, 2) as Record<string, (...args: unknown[]) => unknown>;
    };

    // Same call signature on both sides: app's renderListBlock and share's
    // renderShareShape both push into the nodes array.
    const renderList = (f: Record<string, (...args: unknown[]) => unknown>, shape: unknown, nodes: unknown[]) =>
      srcInfo.which === 'app' ? f.renderListBlock(shape, '', nodes, 0) : f.renderShareShape(shape, '', nodes, 0);
    const renderLabelValue = (f: Record<string, (...args: unknown[]) => unknown>, shape: unknown, nodes: unknown[]) =>
      srcInfo.which === 'app' ? f.renderLabelValueBlock(shape, '', nodes, 0) : f.renderShareShape(shape, '', nodes, 0);

    it('an object item renders its text plus a nested answer-sublist of <li> subs, no literal dash markers', () => {
      const f = fns();
      const shape = {
        kind: 'list', lead: '', ordered: false,
        items: [{ text: '**Target Workloads**:', subs: ['sub alpha', 'sub beta', 'sub gamma'] }],
      };
      const nodes: unknown[] = [];
      renderList(f, shape, nodes);
      const outer = tagsOf(nodes, 'ul').find((n) => n.attrs?.['class'] === 'answer-list');
      assert.ok(outer, 'the outer answer-list <ul> must render');
      assert.equal(tagsOf(nodes, 'li').length, 4, 'one parent li plus three sub lis');
      const sublists = tagsOf(nodes, 'ul').filter((n) => n.attrs?.['class'] === 'answer-list answer-sublist');
      assert.equal(sublists.length, 1, 'exactly one nested answer-sublist');
      const subLis = tagsOf(sublists[0].children ?? [], 'li');
      assert.equal(subLis.length, 3, 'the sublist carries the 3 sub items');
      assert.deepEqual(
        subLis.map((li) => textOf(li.children ?? [])),
        ['sub alpha', 'sub beta', 'sub gamma'],
      );
      // No text node anywhere starts with a literal dash marker; no raw ** either.
      for (const n of flat(nodes)) {
        if (!n.tag && typeof n.text === 'string') {
          assert.ok(!n.text.startsWith('- '), `no text node may start with "- " (got ${JSON.stringify(n.text)})`);
        }
      }
      assert.ok(!textOf(nodes).includes('**'), 'bold markers parse, never print');
      assert.ok(tagsOf(nodes, 'strong').length >= 1, 'the item lead-in renders bold');
    });

    it('an ordered parent list nests an <ol> sublist', () => {
      const f = fns();
      const shape = {
        kind: 'list', lead: '', ordered: true,
        items: [{ text: 'parent', subs: ['sub one'] }],
      };
      const nodes: unknown[] = [];
      renderList(f, shape, nodes);
      assert.ok(tagsOf(nodes, 'ol').some((n) => n.attrs?.['class'] === 'answer-list'));
      assert.ok(tagsOf(nodes, 'ol').some((n) => n.attrs?.['class'] === 'answer-list answer-sublist'));
    });

    it('plain string items render exactly as before — no sublist', () => {
      const f = fns();
      const shape = { kind: 'list', lead: '', ordered: false, items: ['a', 'b'] };
      const nodes: unknown[] = [];
      renderList(f, shape, nodes);
      assert.equal(tagsOf(nodes, 'li').length, 2);
      assert.equal(tagsOf(nodes, 'ul').filter((n) => n.attrs?.['class'] === 'answer-list answer-sublist').length, 0);
      assert.equal(textOf(nodes), 'ab');
    });

    it('a non-web markdown link renders its LABEL text only — no anchor, no raw url syntax', () => {
      const f = fns();
      const nodes = f.parseInlineText('Updated [Preferences & Decisions](file:///C:/example%20repo/x.md) in it') as TestNode[];
      assert.equal(anchorsOf(nodes).length, 0, 'a file: href must never become an anchor');
      assert.ok(nodes.every((n) => n.textNode === true), 'every node is a plain text node');
      assert.deepEqual(
        nodes.map((n) => ['text', n.text ?? '']),
        [['text', 'Updated '], ['text', 'Preferences & Decisions'], ['text', ' in it']],
      );
      const all = textOf(nodes);
      assert.ok(!all.includes('](file'), 'raw markdown-link syntax must not reach the DOM');
      assert.ok(!all.includes('file:///'), 'the URL must not reach the DOM');
    });

    it('http(s) markdown links still anchor exactly as before', () => {
      const f = fns();
      const nodes = f.parseInlineText('See [the doc](https://example.test/doc) now.') as TestNode[];
      const anchors = anchorsOf(nodes);
      assert.equal(anchors.length, 1);
      assert.equal(anchors[0].attrs?.['href'], 'https://example.test/doc');
      assert.deepEqual(anchors[0].children, ['the doc']);
    });

    it('a label-value label renders inline-parsed in <strong> — no literal ** ever', () => {
      const f = fns();
      const nodes: unknown[] = [];
      renderLabelValue(f, { kind: 'label-value', label: '- **X**:', body: '' }, nodes);
      assert.ok(!textOf(nodes).includes('**'), 'the label must never print raw asterisks');
      const outerStrong = tagsOf(nodes, 'strong')[0];
      assert.ok(outerStrong, 'the label renders in <strong>');
      const innerStrong = tagsOf(outerStrong!.children ?? [], 'strong');
      assert.equal(innerStrong.length, 1, 'the bold segment inside the label is bold-parsed');
      assert.deepEqual(innerStrong[0].children, ['X']);
    });
  });
}
