/**
 * Inline answer-card [label](url) markdown-link tests (task tt-aafeccc65f74,
 * 2026-09-28): execute the REAL parseInlineText sources — sliced out of
 * public/app.js and public/share.js (the comparison-renderer-behaviour idiom)
 * against a stubbed h()/document — and assert the node tree the renderer
 * builds. The share page carries a documented verbatim port of these
 * functions, so the SAME cases run against BOTH files: a fix that lands in one
 * and not the other fails here by construction.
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

type Tokens = Array<[string, string]>;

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

/** The module-scope regex consts are NOT functions — slice the single line and
 *  assert it resolved: an empty slice would silently drop the pass. */
function sliceConst(src: string, name: string): string {
  const m = new RegExp(`^const ${name} = .+;$`, 'm').exec(src);
  assert.ok(m, `const ${name} not found in source`);
  return m[0];
}

function inlineFns(src: string) {
  const fnNames = ['extractMarkdownLinks', 'extractLinks', 'parseInlineText', 'splitEmphasis'];
  const fnSlice = fnNames.map((n) => sliceFn(src, n)).join('');
  // The module-scope regex consts are NOT functions: slice each with a line
  // matcher (asserting the anchor resolved), but skip a line that already rides
  // a function slice — sliceFn's `\nfunction ` boundary makes the
  // extractLinks slice swallow the EMPHASIS_RE const line that sits before
  // splitEmphasis, and re-prepending it would declare the const twice.
  const constLines = ['MARKDOWN_LINK_RE', 'EMPHASIS_RE']
    .map((n) => sliceConst(src, n))
    .filter((line) => !fnSlice.includes(line));
  // The consts must precede the functions in the eval'd slice: the functions
  // reference them lexically.
  const slice = [...constLines, fnSlice].join('\n');
  for (const n of fnNames) assert.ok(slice.includes(`function ${n}(`), `slice missing ${n}`);
  // WP-2 (2026-11-13): app.js anchors now take their target from the
  // linkTargetFor helper (same-origin -> no target). The helper is a new free
  // identifier of the parseInlineText slice, so it rides the sandbox WHEN the
  // source defines it; share.js is the pre-WP2 verbatim port and keeps its
  // literal _blank (harness rule 2: every free identifier, only when real).
  const hasHelper = src.includes('function linkTargetFor(');
  const helperSlice = hasHelper ? sliceFn(src, 'linkTargetFor') : '';
  const locationStub = {
    href: 'https://voice-inbox-relay.exampleterm11.workers.dev/index.html',
    origin: 'https://voice-inbox-relay.exampleterm11.workers.dev',
  };
  const h = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): TestNode => ({
    tag,
    attrs: attrs ?? {},
    children,
  });
  const document = { createTextNode: (t: string): TestNode => ({ textNode: true, text: t }) };
  const factory = new Function(
    'h', 'document', 'location',
    `${helperSlice}\n${slice}\n; return { extractMarkdownLinks, extractLinks, parseInlineText, splitEmphasis };`
  );
  return factory(h, document, locationStub) as {
    extractMarkdownLinks: (t: string) => unknown[];
    extractLinks: (t: string) => unknown[];
    parseInlineText: (t: string) => TestNode[];
    splitEmphasis: (t: string) => unknown[];
  };
}

/** Depth-first walk of the stubbed tree: anchor/strong children are plain
 *  strings, text comes from the createTextNode stub. */
function flat(nodes: unknown[], out: TestNode[] = []): TestNode[] {
  for (const n of nodes) {
    if (typeof n === 'string') { out.push({ text: n }); continue; }
    const node = n as TestNode;
    if (!node || typeof node !== 'object') { out.push({ text: String(node) }); continue; }
    out.push(node);
    if (node.children) flat(node.children, out);
  }
  return out;
}

function anchorsOf(nodes: TestNode[]): TestNode[] {
  return flat(nodes).filter((n) => n.tag === 'a');
}

/** Ordered [kind, content] stream — kind is 'text' | 'a' | 'strong' — so a
 *  mixed line's render order can be pinned end to end. */
function tokens(nodes: unknown[], out: Tokens = []): Tokens {
  for (const n of nodes) {
    if (typeof n === 'string') { out.push(['text', n]); continue; }
    const node = n as TestNode;
    if (!node || typeof node !== 'object') { out.push(['text', String(node)]); continue; }
    if (node.textNode) { out.push(['text', node.text ?? '']); continue; }
    if (node.tag === 'a' || node.tag === 'strong') {
      const text = (node.children ?? []).map((c) => String(c)).join('');
      out.push([node.tag, text]);
      continue;
    }
    if (node.children) tokens(node.children, out);
  }
  return out;
}

function textOf(nodes: TestNode[]): string {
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
  describe(`inline answer-card links — ${srcInfo.label}`, () => {
    // Sliced per-test, not at describe-collection time: a source that cannot
    // yield the functions (the pre-fix copies in the discrimination proof)
    // must fail the INDIVIDUAL tests — a collection-time throw leaves the
    // node --test exit code at 0, which would make the proof inert.
    const fns = () => inlineFns(readFileSync(srcPath(srcInfo.which), 'utf8'));

    it('renders a [label](url) markdown link as exactly one tappable anchor carrying the label', () => {
      const { parseInlineText } = fns();
      const nodes = parseInlineText('[Message us on WhatsApp](https://wa.me/15551234567)');
      const anchors = anchorsOf(nodes);
      assert.equal(anchors.length, 1, 'exactly one anchor node');
      const a = anchors[0];
      assert.equal(a.attrs?.['href'], 'https://wa.me/15551234567');
      assert.equal(a.attrs?.['target'], '_blank');
      assert.equal(a.attrs?.['rel'], 'noopener');
      assert.deepEqual(
        a.children,
        ['Message us on WhatsApp'],
        'the anchor’s children are the label text, never the URL'
      );
    });

    it('mixed line: bold, bare URL (trailing comma trimmed) and markdown link, in order', () => {
      const { parseInlineText } = fns();
      const nodes = parseInlineText(
        'Call **now** or visit https://example.com/a, or [tap here](https://x.test/b).'
      );
      assert.deepEqual(tokens(nodes), [
        ['text', 'Call '],
        ['strong', 'now'],
        ['text', ' or visit '],
        ['a', 'https://example.com/a'],
        ['text', ','],
        ['text', ' or '],
        ['a', 'tap here'],
        ['text', '.'],
      ]);
      // The markdown anchor's URL lives in its href, never as anchor text.
      const md = anchorsOf(nodes).find((a) => a.children?.[0] === 'tap here');
      assert.ok(md, 'the tap-here anchor must exist');
      assert.equal(md.attrs?.['href'], 'https://x.test/b');
    });

    // 2026-11-10 contract change (vi-695d2f20baa8 wave): a non-http markdown
    // link renders its LABEL text only — zero anchors AND the URL string never
    // reaches the DOM (strictly safer than the old raw-literal pins, which
    // printed the full `[label](url)` syntax).
    it('javascript: href renders its label only — zero anchors, URL absent', () => {
      const { parseInlineText } = fns();
      const nodes = parseInlineText('[click me](javascript:alert(1))');
      assert.equal(anchorsOf(nodes).length, 0, 'a javascript: href must never become an anchor');
      assert.ok(textOf(nodes).includes('click me'), 'the label text survives');
      assert.ok(!textOf(nodes).includes('javascript:'), 'the URL must not reach the DOM');
    });

    it('non-http scheme (ftp) renders its label only — zero anchors, URL absent', () => {
      const { parseInlineText } = fns();
      const nodes = parseInlineText('[file](ftp://example.com/x)');
      assert.equal(anchorsOf(nodes).length, 0);
      assert.ok(textOf(nodes).includes('file'));
      assert.ok(!textOf(nodes).includes('ftp://'), 'the URL must not reach the DOM');
    });

    it('relative path renders its label only — zero anchors, URL absent', () => {
      const { parseInlineText } = fns();
      const nodes = parseInlineText('[page](/settings)');
      assert.equal(anchorsOf(nodes).length, 0);
      assert.ok(textOf(nodes).includes('page'));
      assert.ok(!textOf(nodes).includes('/settings'), 'the URL must not reach the DOM');
    });

    it('a >1000-char URL is not truncated and does not throw', () => {
      const { parseInlineText } = fns();
      const url = `https://x.test/${'a'.repeat(1200)}`;
      const nodes = parseInlineText(`[long](${url})`);
      const anchors = anchorsOf(nodes);
      assert.equal(anchors.length, 1);
      assert.equal((anchors[0].attrs?.['href'] as string).length, 'https://x.test/'.length + 1200);
      assert.equal(anchors[0].attrs?.['href'], url);
    });

    it('markdown link inside bold falls through as literal bold text (bold is not link-parsed)', () => {
      const { parseInlineText } = fns();
      const nodes = parseInlineText('**[x](https://y.test)**');
      assert.equal(anchorsOf(nodes).length, 0, 'bold segments are not link-parsed');
      assert.equal(nodes.length, 1);
      assert.equal(nodes[0].tag, 'strong');
      assert.deepEqual(nodes[0].children, ['[x](https://y.test)']);
    });
  });
}
