/**
 * Desktop master-detail split pins (UI redesign phase 2, 2026-10-16).
 *
 * Reads public/styles.css and public/app.js from source (like theme-tokens)
 * and pins the split's structural invariants:
 *
 *   P1  every CSS rule naming `split` lives inside an
 *       `@media (min-width: 1024px)` block — and every media query naming 1024
 *       is min-width-gated (the double scope: media query AND .split-*
 *       classes that exist only in the split DOM — phone rendering stays
 *       byte-identical because no scope can match <1024px; other desktop-only
 *       sections may own their own 1024 block — the settings page does since
 *       the models-page wave — what stays forbidden is a 1024-named query that
 *       could match a phone, like max-width).
 *   P2  no `border-radius` declaration carries a <N>px literal outside the
 *       allowlist (:focus-visible's 4px outline ring, .wave-bar's 2px bars;
 *       50% circles and 0-corner shorthands carry no px) — the phase-1/2
 *       radius scale is token-only.
 *   P3  the JS breakpoint (splitMedia's matchMedia) and the CSS split media
 *       query state the SAME number — a one-sided edit must go red.
 *
 * Each detector is proven able to fail on an inline known-bad fixture in
 * this file before it is trusted on the real bytes (the theme-tokens header
 * documents three historically inert checks — never repeat that).
 */
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox (works from dist/tests too)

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

/** Index of the `}` closing the `{` at openIdx. */
function matchBrace(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The [start, end] spans of every `@media (min-width: 1024px)` block. */
function splitMediaBlocks(css: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of css.matchAll(/@media[^{]*\(min-width:\s*1024px\)[^{]*\{/g)) {
    const open = m.index! + m[0].length - 1;
    const close = matchBrace(css, open);
    if (close >= 0) out.push([m.index!, close]);
  }
  return out;
}

/** Flat "selector { body }" scan — at-rule headers never match (their `{` is
 *  followed by a nested `{`, which [^{}]* cannot cross). */
const FLAT_RULE = /[^{}]+\{[^{}]*\}/g;

/** P1 detector: split-named rules sitting OUTSIDE every 1024 min-width block. */
function splitRulesOutsideBlock(css: string): string[] {
  const blocks = splitMediaBlocks(css);
  const out: string[] = [];
  for (const m of css.matchAll(FLAT_RULE)) {
    if (!/split/i.test(m[0])) continue;
    const inBlock = blocks.some(([s, e]) => m.index >= s && m.index <= e);
    if (!inBlock) out.push(m[0].slice(0, m[0].indexOf('{')).trim().slice(0, 80));
  }
  return out;
}

/** P1b detector: every media condition in the file naming 1024. */
function mediaQueriesNaming1024(css: string): string[] {
  return [...css.matchAll(/@media[^{]*1024[^{]*/g)].map((m) => m[0].trim().slice(0, 80));
}

/** P2 detector: px literals in border-radius values outside the allowlist
 *  (:focus-visible 4px, .wave-bar 2px, .ann-mark 3px). */
function offScaleRadii(css: string): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(FLAT_RULE)) {
    const rule = m[0];
    const sel = rule.slice(0, rule.indexOf('{')).trim();
    for (const d of rule.matchAll(/border-radius:\s*([^;}]+)/g)) {
      const px = [...d[1].matchAll(/(\d+(?:\.\d+)?)px/g)].map((p) => p[1]);
      if (!px.length) continue; // tokens, 0-corners, percentages — no px literal
      const ok =
        (sel.includes(':focus-visible') && px.every((n) => n === '4')) ||
        (sel.includes('.wave-bar') && px.every((n) => n === '2')) ||
        // 2026-10-17 design review: an inline <mark> highlight sits INSIDE
        // text, so the scale's smallest radius reads too round at 2px and
        // too heavy at 4px — 3px is the deliberate sub-scale value.
        (sel.includes('.ann-mark') && px.every((n) => n === '3')) ||
        // 2026-10-24 image viewer WP-1: the fullscreen zoomable image keeps a
        // near-square 2px corner — 8px+ reads as a card, not a canvas.
        (sel.includes('.imgviewer-img') && px.every((n) => n === '2'));
      if (!ok) out.push(`${sel.slice(0, 60)} -> border-radius: ${d[1].trim().slice(0, 40)}`);
    }
  }
  return out;
}

/** P3 detector: [js breakpoint, css breakpoint] (null where absent). The CSS
 *  side reads the SPLIT media query's number (styles.css has other min-width
 *  queries — 681px footer rules — that are not the split's). */
function breakpoints(appJs: string, css: string): [number | null, number | null] {
  const js = /matchMedia\('\(min-width:\s*(\d+)px\)'\)/.exec(stripJsComments(appJs));
  const cssBp = /@media[^{]*\(min-width:\s*(\d+)px\)[^{]*\{[^{]*split/.exec(stripCssComments(css));
  return [js ? Number(js[1]) : null, cssBp ? Number(cssBp[1]) : null];
}

const cssReal = stripCssComments(readPublic('styles.css'));
const appReal = readPublic('app.js');

describe('desktop split: detectors fail on known-bad fixtures (can-fail proofs)', () => {
  it('P1 flags a split rule outside the 1024 media block', () => {
    const bad = '@media (min-width: 1024px) { .split-wrap { display: grid; } }\n.split-list { overflow-y: auto; }';
    assert.deepEqual(splitRulesOutsideBlock(bad), ['.split-list']);
    assert.deepEqual(splitRulesOutsideBlock('@media (min-width: 1024px) { .split-wrap { display: grid; } }'), []);
  });

  it('P1 sees every media query naming 1024 and the min-width gate is enforced on each', () => {
    assert.equal(
      mediaQueriesNaming1024('@media (min-width: 1024px) { .a { color: red; } }').length, 1);
    const two = mediaQueriesNaming1024('@media (min-width: 1024px) { .a { color: red; } }\n@media (max-width: 1024px) { .b { color: blue; } }');
    assert.equal(two.length, 2, 'a second 1024-named query is still enumerated');
    // The P1 rule is per-query min-width — prove the check catches a phone-matching gate.
    assert.doesNotMatch(two[1], /min-width:\s*1024px/, 'the fixture must carry a non-min-width gate to flag');
  });

  it('P2 flags an off-scale px radius', () => {
    const bad = '.thing { border-radius: 6px; }';
    assert.equal(offScaleRadii(bad).length, 1);
    // the allowlist itself passes
    const good = ':focus-visible { border-radius: 4px; }\n.wave-bar { border-radius: 2px; }\n.other { border-radius: 50%; border-radius: var(--r-md) var(--r-md) 0 0; border-radius: 0; }';
    assert.deepEqual(offScaleRadii(good), []);
  });

  it('P3 flags a one-sided breakpoint edit', () => {
    const [j, c] = breakpoints(
      "const splitMedia = window.matchMedia('(min-width: 1024px)');",
      '@media (min-width: 1280px) { .split-wrap { display: grid; } }');
    assert.notDeepEqual(j, c);
    assert.deepEqual(breakpoints("matchMedia('(min-width: 1024px)')", '@media (min-width: 1024px) { .split-list { overflow: auto; } }'), [1024, 1024]);
  });
});

describe('desktop split: styles.css', () => {
  it('P1 every split-named rule sits inside a 1024 min-width media block', () => {
    const outside = splitRulesOutsideBlock(cssReal);
    assert.deepEqual(outside, [], `split rules outside the 1024 blocks: ${outside.join(' | ')}`);
    const queries = mediaQueriesNaming1024(cssReal);
    assert.ok(queries.length >= 1, 'at least one 1024 media query must exist');
    for (const q of queries) {
      assert.match(q, /min-width:\s*1024px/,
        `every media query naming 1024 must be min-width-gated — a max-width/other gate would hit phones: ${q}`);
    }
  });

  it('P2 no off-scale px border-radius', () => {
    const bad = offScaleRadii(cssReal);
    assert.deepEqual(bad, [], `off-scale px radii: ${bad.join(' | ')}`);
  });
});

describe('desktop split: breakpoint parity (app.js <-> styles.css)', () => {
  it('P3 splitMedia and the CSS split media query state the same number', () => {
    const [j, c] = breakpoints(appReal, cssReal);
    assert.notEqual(j, null, 'app.js splitMedia matchMedia not found');
    assert.notEqual(c, null, 'styles.css split media query not found');
    assert.equal(j, c, `JS breakpoint ${j} != CSS breakpoint ${c}`);
    assert.equal(j, 1024);
  });
});
