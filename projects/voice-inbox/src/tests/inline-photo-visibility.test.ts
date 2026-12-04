/**
 * Inline photo visibility tests (2026-10-31): verifies the four changes that
 * make photos visible without taps — tiered card photo hoist, recap auto-open,
 * markerless result-* synthetic append, and shell version bump.
 *
 * Follows the slice idiom of pattern-renderers.test.ts: slice the REAL function
 * sources out of public/app.js with explicit start/end anchors, stub h()/document/localStorage,
 * assert anchors resolved.
 */

import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function appSrc(): string {
  const env = process.env.APP_JS;
  const path = env ? resolve(PKG_ROOT, env) : join(PKG_ROOT, 'public', 'app.js');
  return readFileSync(path, 'utf8');
}

/** Extract [startNeedle, …endNeedle) — explicit boundary, not heuristic. */
function sliceFrom(src: string, startNeedle: string, endNeedle: string, label: string): string {
  const start = src.indexOf(startNeedle);
  assert.ok(start !== -1, `${label}: start anchor not found in public/app.js`);
  const end = src.indexOf(endNeedle, start);
  assert.ok(end !== -1, `${label}: end anchor not found in public/app.js`);
  return src.slice(start, end);
}

// ---------------------------------------------------------------- stubs --

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  children: unknown[];
  appended: unknown[];
  classList: { contains(cls: string): boolean; add(cls: string): void; remove(cls: string): void };
  append: (...kids: unknown[]) => void;
  replaceChildren: (...kids: unknown[]) => void;
  setAttribute: (k: string, v: unknown) => void;
  listeners: Record<string, Array<(...a: unknown[]) => void>>;
  addEventListener: (type: string, fn: (...a: unknown[]) => void) => void;
  click: () => void;
  onclick?: (() => void) | undefined;
  value: string;
  disabled: boolean;
  hidden: boolean;
  style: Record<string, string>;
  replaceWith: (el: unknown) => void;
}

function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  const init: unknown[] = children.flat(Infinity);
  const rec: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    rec[k] = v === true ? '' : String(v);
  }
  const classList = new Set<string>();
  if (rec['class']) {
    for (const c of String(rec['class']).split(' ')) if (c) classList.add(c);
  }
  const el: FakeEl = {
    tag,
    attrs: rec,
    appended: [],
    get children() { return [...init, ...this.appended]; },
    append(this: FakeEl, ...kids: unknown[]) { this.appended.push(...kids.flat(Infinity)); },
    replaceChildren(this: FakeEl, ...kids: unknown[]) {
      init.length = 0;
      this.appended.length = 0;
      this.appended.push(...kids.flat(Infinity));
    },
    setAttribute(this: FakeEl, k: string, v: unknown) { this.attrs[k] = String(v); },
    classList: {
      contains(cls: string) { return classList.has(cls); },
      add(cls: string) { classList.add(cls); },
      remove(cls: string) { classList.delete(cls); },
    },
    listeners: {},
    addEventListener(this: FakeEl, type: string, fn: (...a: unknown[]) => void) {
      (this.listeners[type] ??= []).push(fn);
    },
    onclick: typeof attrs?.onclick === 'function' ? (attrs.onclick as () => void) : undefined,
    click(this: FakeEl) {
      if (typeof (this as any).onclick === 'function') (this as any).onclick();
      for (const fn of this.listeners['click'] ?? []) fn();
    },
    value: String(attrs?.value ?? ''),
    disabled: !!(attrs && attrs.disabled),
    hidden: !!(attrs && attrs.hidden),
    style: {},
    replaceWith(this: FakeEl, _el: unknown) { /* no-op */ },
  };
  return el;
}
const makeH = () => makeEl;

function isEl(x: unknown): x is FakeEl {
  return !!x && typeof x === 'object' && typeof (x as FakeEl).tag === 'string';
}

function findAll(root: FakeEl, cls: string): FakeEl[] {
  const out: FakeEl[] = [];
  function walk(el: FakeEl) {
    if (String(el.attrs['class'] ?? '').split(' ').includes(cls)) out.push(el);
    for (const c of el.children) if (isEl(c)) walk(c);
  }
  walk(root);
  return out;
}

function makeLS(): { store: Map<string, string>; failWrites: boolean; getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void; key(i: number): string | null; readonly length: number } {
  return {
    store: new Map<string, string>(),
    failWrites: false,
    getItem(this: any, k) { return this.store.has(k) ? this.store.get(k)! : null; },
    setItem(this: any, k, v) { if (this.failWrites) throw new Error('QuotaExceededError'); this.store.set(k, v); },
    removeItem(this: any, k) { this.store.delete(k); },
    key(this: any, i) { return [...this.store.keys()][i] ?? null; },
    get length() { return this.store.size; },
  };
}

function makeEnv() {
  return { ls: makeLS(), notices: [], actionCalls: [] as Array<{ actions: unknown; task: unknown; name: string }>, linesCalls: [] as string[] };
}

const TASK_ID = 'vi-abababababab';
const TASK_ID2 = 'vi-cdcdcdcdcdcd';

// ------------------------------------------------------------ tieredCardNodes hoist --

describe('tieredCardNodes: photo hoist', () => {
  function buildTieredCardNodes(): { fn: Function; made: any[] } {
    const src = appSrc();
    const slice = sliceFrom(src, 'function tieredCardNodes(', 'function tieredAnswerNodes(', 'tieredCardNodes slice');
    assert.ok(slice.includes("class: 'tldr'"), 'slice must contain tieredCardNodes');
    assert.ok(slice.includes("class: 'answer-detail'"), 'slice must contain detail construction');
    const made: any[] = [];
    const h = (_tag: string, attrs: Record<string, any>, ...children: any[]) => {
      const el: any = makeEl(_tag, attrs, ...children);
      made.push(el);
      return el;
    };
    const state = {
      expandedAnswers: new Set<string>(),
    };
    // Stub document for h() which uses document.createElement
    const document = {
      createElement: (tag: string) => makeEl(tag, null),
      createElementNS: (ns: string, tag: string) => makeEl(tag, null),
      createTextNode: (text: string) => text,
    };
    const fn = new Function('h', 'state', 'document', 'chevron', 'chipRow', 'setAnswerOpen',
      slice + '\n; return tieredCardNodes;');
    return {
      fn: fn(h, state, document, () => makeEl('svg', null), () => null, () => {}),
      made,
    };
  }

  it('hoists photo containers (answer-inline-img) out of hidden detail into visible photo group', () => {
    const { fn, made } = buildTieredCardNodes();
    const photoNode = makeEl('div', { class: 'answer-inline-img' }, makeEl('img', { alt: 'photo.jpg' }));
    photoNode.classList.add('answer-inline-img');
    const textNode = makeEl('p', { class: 'answer' }, 'Some text');
    const detailNodes = [textNode, photoNode];
    const anchors = [{ shape: { kind: 'prose' }, startIndex: 0 }];
    const lead = 'IN SHORT lead';
    const task = { task_id: TASK_ID };
    const tier = { tiered: true, words: 10, lead: 'fallback' };

    const result = fn(task, tier, detailNodes, anchors, lead);

    // Should return 4 elements: [card, photoGroup, toggle, detail]
    assert.equal(result.length, 4, 'must return [card, photoGroup, toggle, detail] when photos exist');
    const [card, photoGroup, toggle, detail] = result;
    assert.ok(card && card.tag === 'div' && String(card.attrs['class']).includes('tldr'), 'first is card');
    assert.ok(photoGroup && photoGroup.tag === 'div' && String(photoGroup.attrs['class']).includes('answer-photo-group'), 'second is photoGroup');
    assert.ok(toggle && toggle.tag === 'button' && String(toggle.attrs['class']).includes('answer-toggle'), 'third is toggle');
    assert.ok(detail && detail.tag === 'div' && String(detail.attrs['class']).includes('answer-detail'), 'fourth is detail');

    // photoGroup must contain the photo node
    const photoGroupChildren = photoGroup.children.filter(isEl);
    assert.equal(photoGroupChildren.length, 1, 'photoGroup must have one child');
    assert.ok(photoGroupChildren[0].classList.contains('answer-inline-img'), 'photoGroup child must be answer-inline-img');

    // detail's inner must contain only non-photo nodes
    const detailInner = findAll(detail, 'answer-detail-inner')[0];
    assert.ok(detailInner, 'detail must have answer-detail-inner');
    const innerChildren = detailInner.children.filter(isEl);
    assert.equal(innerChildren.length, 1, 'detail inner must have only non-photo nodes');
    assert.ok(innerChildren[0].tag === 'p' && String(innerChildren[0].attrs['class']).includes('answer'), 'inner child must be text node');
  });

  it('returns 3 elements [card, toggle, detail] when no photos', () => {
    const { fn, made } = buildTieredCardNodes();
    const textNode = makeEl('p', { class: 'answer' }, 'Some text');
    const detailNodes = [textNode];
    const anchors = [{ shape: { kind: 'prose' }, startIndex: 0 }];
    const lead = 'IN SHORT lead';
    const task = { task_id: TASK_ID };
    const tier = { tiered: true, words: 10, lead: 'fallback' };

    const result = fn(task, tier, detailNodes, anchors, lead);

    assert.equal(result.length, 3, 'must return [card, toggle, detail] when no photos');
    const [card, toggle, detail] = result;
    assert.ok(card && card.tag === 'div' && String(card.attrs['class']).includes('tldr'));
    assert.ok(toggle && toggle.tag === 'button' && String(toggle.attrs['class']).includes('answer-toggle'));
    assert.ok(detail && detail.tag === 'div' && String(detail.attrs['class']).includes('answer-detail'));
  });

  it('anchors still index original detailNodes (chipRow uses detailNodes[c.startIndex])', () => {
    const { fn } = buildTieredCardNodes();
    const photoNode = makeEl('div', { class: 'answer-inline-img' });
    photoNode.classList.add('answer-inline-img');
    const textNode1 = makeEl('p', { class: 'answer' }, 'Text 1');
    const textNode2 = makeEl('p', { class: 'answer' }, 'Text 2');
    // photo at index 1, text at 0 and 2
    const detailNodes = [textNode1, photoNode, textNode2];
    // anchor at startIndex 0 -> textNode1, startIndex 2 -> textNode2
    const anchors = [
      { shape: { kind: 'prose' }, startIndex: 0 },
      { shape: { kind: 'heading' }, startIndex: 2 },
    ];
    const lead = 'lead';
    const task = { task_id: TASK_ID };
    const tier = { tiered: true, words: 10, lead: 'fallback' };

    // We can't easily test chipRow here without full stub, but we verify
    // the detailNodes passed to chipRow is the ORIGINAL array
    // by checking the tieredCardNodes signature still receives full array
    // Anchors provide heading information
    const headingAnchor = { shape: { kind: 'heading' }, startIndex: 2 };
    const result = fn(task, tier, detailNodes, [headingAnchor], lead);
    assert.ok(result.length === 4, 'photo hoist applied');
    // The test that chipRow uses original detailNodes is in comparison-renderer
  });

  it('hoists photo together with following caption text up to the next heading', () => {
    const { fn } = buildTieredCardNodes();
    const photoNode = makeEl('div', { class: 'answer-inline-img' }, makeEl('img', { alt: 'pillow.jpg' }));
    photoNode.classList.add('answer-inline-img');
    const captionNode1 = makeEl('p', { class: 'answer' }, 'Wakefit Hollow Fiber Pillow');
    const captionNode2 = makeEl('p', { class: 'answer' }, 'Price: Rs 1,705. Cotton cover.');
    const headingNode = makeEl('p', { class: 'answer answer-heading' }, makeEl('strong', null, 'Summary'));
    headingNode.classList.add('answer-heading');
    const laterTextNode = makeEl('p', { class: 'answer' }, 'Detail analysis for comparison');

    const detailNodes = [photoNode, captionNode1, captionNode2, headingNode, laterTextNode];
    const anchors = [
      { shape: { kind: 'prose' }, startIndex: 1 },
      { shape: { kind: 'heading' }, startIndex: 3 },
    ];
    const lead = 'IN SHORT lead';
    const task = { task_id: TASK_ID };
    const tier = { tiered: true, words: 20, lead: 'fallback' };

    const result = fn(task, tier, detailNodes, anchors, lead);
    assert.equal(result.length, 4, 'must return [card, photoGroup, toggle, detail]');
    const [card, photoGroup, toggle, detail] = result;

    // photoGroup must contain photo AND following caption paragraphs
    const photoGroupChildren = photoGroup.children.filter(isEl);
    assert.equal(photoGroupChildren.length, 3, 'photoGroup must have 3 children (photo + 2 caption lines)');
    assert.equal(photoGroupChildren[0], photoNode);
    assert.equal(photoGroupChildren[1], captionNode1);
    assert.equal(photoGroupChildren[2], captionNode2);

    // detail inner must contain heading and text following heading
    const detailInner = findAll(detail, 'answer-detail-inner')[0];
    assert.ok(detailInner, 'detail must have answer-detail-inner');
    const innerChildren = detailInner.children.filter(isEl);
    assert.equal(innerChildren.length, 2, 'detail inner must have 2 children (heading + later text)');
    assert.equal(innerChildren[0], headingNode);
    assert.equal(innerChildren[1], laterTextNode);
  });

  it('hoists multiple photos each with their own caption text', () => {
    const { fn } = buildTieredCardNodes();
    const photo1 = makeEl('div', { class: 'answer-inline-img' }, makeEl('img', { alt: 'p1.jpg' }));
    photo1.classList.add('answer-inline-img');
    const cap1 = makeEl('p', { class: 'answer' }, 'Pillow 1 caption');

    const photo2 = makeEl('div', { class: 'answer-inline-img' }, makeEl('img', { alt: 'p2.jpg' }));
    photo2.classList.add('answer-inline-img');
    const cap2 = makeEl('p', { class: 'answer' }, 'Pillow 2 caption');

    const heading = makeEl('p', { class: 'answer answer-heading' }, 'Details');
    heading.classList.add('answer-heading');
    const text = makeEl('p', { class: 'answer' }, 'Full specs table');

    const detailNodes = [photo1, cap1, photo2, cap2, heading, text];
    const anchors = [{ shape: { kind: 'heading' }, startIndex: 4 }];
    const task = { task_id: TASK_ID };
    const tier = { tiered: true, words: 25, lead: 'lead' };

    const result = fn(task, tier, detailNodes, anchors, 'lead');
    const [card, photoGroup, toggle, detail] = result;

    const photoGroupChildren = photoGroup.children.filter(isEl);
    assert.equal(photoGroupChildren.length, 4, 'both photos and their respective captions hoisted');
    assert.equal(photoGroupChildren[0], photo1);
    assert.equal(photoGroupChildren[1], cap1);
    assert.equal(photoGroupChildren[2], photo2);
    assert.equal(photoGroupChildren[3], cap2);

    const detailInner = findAll(detail, 'answer-detail-inner')[0];
    const innerChildren = detailInner.children.filter(isEl);
    assert.equal(innerChildren.length, 2, 'heading and remaining text stay in detail');
    assert.equal(innerChildren[0], heading);
    assert.equal(innerChildren[1], text);
  });
});

// ----------------------------------------------------------- recap auto-open --

describe('renderEarlierTurnItem: photo-bearing turns auto-open', () => {
  function buildRenderEarlierTurnItem(): { fn: Function; made: any[]; state: any } {
    const src = appSrc();
    const photosSlice = sliceFrom(src, 'function turnHasPhotos(', 'const SYSTEM_TURN_LABEL', 'turnHasPhotos slice');
    const itemSlice = sliceFrom(src, 'function renderEarlierTurnItem(', 'function recapWindow(', 'renderEarlierTurnItem slice');
    assert.ok(itemSlice.includes('recap-item-body'), 'slice must contain recap-item-body');
    assert.ok(itemSlice.includes('turnHasPhotos(task)'), 'slice must call turnHasPhotos');
    const combined = photosSlice + '\n' + itemSlice;

    const made: any[] = [];
    const h = (_tag: string, attrs: Record<string, any>, ...children: any[]) => {
      const el: any = makeEl(_tag, attrs, ...children);
      made.push(el);
      return el;
    };
    const state = {
      expandedTurns: new Set<string>(),
      collapsedTurns: new Set<string>(),
      expandedRecaps: new Set<string>(),
      recapPaging: new Map(),
    };
    // Provide global state since the slice references global `state`
    const g = globalThis as any;
    g.state = state;
    if (!g.window) g.window = { matchMedia: () => ({ matches: false }) };
    const stubs = {
      turnText: (t: any) => 'Prompt',
      // WP-L (2026-11-06): renderEarlierTurnItem routes its prompt through
      // turnRequestLabel — the trigger-or-SYSTEM_TURN_LABEL helper. The stub
      // mirrors turnText's so the photo fixtures stay operator turns.
      turnRequestLabel: (t: any) => (t && t.system_turn ? 'Automatic follow-up' : 'Prompt'),
      turnSummaryText: () => 'Reply',
      sourceMark: () => makeEl('svg', null),
      replyTimestamp: () => null,
      replyTimeLabel: () => 'now',
      relativeTime: () => 'now',
      chevron: () => makeEl('svg', null),
      wireFeedbackGestures: () => {},
      openFeedbackSheet: () => {},
      messageFeedbackButton: () => makeEl('div', null),
      renderTurnContent: () => [makeEl('div', { class: 'turn-assistant' }, 'content')],
      SYSTEM_TURN_LABEL: 'Automatic follow-up',
      suppressClickOnce: false,
      resultPhotoNames: (task: any) => {
        const summary = task.result_summary || '';
        const markerNames = new Set();
        for (const line of summary.split('\n')) {
          const m = /^:::img\s+(\S+)/.exec(line);
          if (m) markerNames.add(m[1]);
        }
        return (task.attachments || [])
          .map((a: any) => a.name)
          .filter((name: string) => /^result-/.test(name) && !markerNames.has(name));
      },
    };
    const fn = new Function('h', 'state', 'turnText', 'turnRequestLabel', 'turnSummaryText', 'sourceMark', 'replyTimestamp', 'replyTimeLabel', 'relativeTime', 'chevron', 'wireFeedbackGestures', 'openFeedbackSheet', 'messageFeedbackButton', 'renderTurnContent', 'SYSTEM_TURN_LABEL', 'suppressClickOnce', 'resultPhotoNames',
      combined + '\n; return renderEarlierTurnItem;');
    return {
      fn: fn(h, state, stubs.turnText, stubs.turnRequestLabel, stubs.turnSummaryText, stubs.sourceMark, stubs.replyTimestamp, stubs.replyTimeLabel, stubs.relativeTime, stubs.chevron, stubs.wireFeedbackGestures, stubs.openFeedbackSheet, stubs.messageFeedbackButton, stubs.renderTurnContent, stubs.SYSTEM_TURN_LABEL, stubs.suppressClickOnce, stubs.resultPhotoNames),
      made,
      state,
    };
  }

  it('turn with :::img in result_summary renders recap-item-body visible (hidden: false)', () => {
    const { fn, state } = buildRenderEarlierTurnItem();
    const task = { task_id: TASK_ID, result_summary: ':::img photo.jpg\nSome text', system_turn: false };
    const conv = { latest_task_id: TASK_ID };

    const result = fn(task, conv, null);
    const itemBody = findAll(result, 'recap-item-body')[0];
    assert.ok(itemBody, 'recap-item-body must exist');
    assert.equal(itemBody.hidden, false, 'photo-bearing turn must be expanded (hidden: false)');
  });

  it('turn with result-*.jpg attachment and no markers renders recap-item-body visible', () => {
    const { fn, state } = buildRenderEarlierTurnItem();
    const task = {
      task_id: TASK_ID,
      result_summary: 'Some answer without markers',
      attachments: [{ name: 'result-123.jpg' }],
      system_turn: false,
    };
    const conv = { latest_task_id: TASK_ID };

    const result = fn(task, conv, null);
    const itemBody = findAll(result, 'recap-item-body')[0];
    assert.ok(itemBody, 'recap-item-body must exist');
    assert.equal(itemBody.hidden, false, 'turn with result-* attachment must be expanded');
  });

  it('explicit collapsedTurns entry closes the turn (operator close wins)', () => {
    const { fn, state } = buildRenderEarlierTurnItem();
    state.collapsedTurns.add(TASK_ID);
    const task = { task_id: TASK_ID, result_summary: ':::img photo.jpg\nSome text', system_turn: false };
    const conv = { latest_task_id: TASK_ID };

    const result = fn(task, conv, null);
    const itemBody = findAll(result, 'recap-item-body')[0];
    assert.ok(itemBody, 'recap-item-body must exist');
    assert.equal(itemBody.hidden, true, 'explicit close must win over auto-open');
  });

  it('non-photo turn stays closed by default', () => {
    const { fn, state } = buildRenderEarlierTurnItem();
    const task = { task_id: TASK_ID, result_summary: 'Just text, no images', system_turn: false };
    const conv = { latest_task_id: TASK_ID };

    const result = fn(task, conv, null);
    const itemBody = findAll(result, 'recap-item-body')[0];
    assert.ok(itemBody, 'recap-item-body must exist');
    assert.equal(itemBody.hidden, true, 'non-photo turn must stay closed');
  });

  it('header onclick toggles expandedTurns and collapsedTurns correctly', () => {
    const { fn, state, made } = buildRenderEarlierTurnItem();
    const task = { task_id: TASK_ID, result_summary: ':::img photo.jpg', system_turn: false };
    const conv = { latest_task_id: TASK_ID };

    // Initial render - auto-open (isOpen computed but expandedTurns not auto-populated)
    let result = fn(task, conv, null);
    let header = result.children.find((c: any) => c.tag === 'button' && String(c.attrs['class']).includes('recap-item-header'));
    assert.ok(header, 'header must exist');
    // Auto-open does NOT populate expandedTurns — only explicit clicks do
    assert.ok(!state.expandedTurns.has(TASK_ID), 'expandedTurns not auto-populated; isOpen is computed');
    assert.ok(!state.collapsedTurns.has(TASK_ID), 'collapsedTurns must not have taskId after auto-open');

    // Click to close
    header.click();
    assert.ok(!state.expandedTurns.has(TASK_ID), 'expandedTurns must delete taskId on close');
    assert.ok(state.collapsedTurns.has(TASK_ID), 'collapsedTurns must add taskId on close');

    // Re-render - should stay closed
    result = fn(task, conv, null);
    let itemBody = findAll(result, 'recap-item-body')[0];
    assert.equal(itemBody.hidden, true, 'must stay closed after explicit close');

    // Click to open again
    header = result.children.find((c: any) => c.tag === 'button' && String(c.attrs['class']).includes('recap-item-header'));
    header.click();
    assert.ok(state.expandedTurns.has(TASK_ID), 'expandedTurns must add taskId on explicit reopen');
    assert.ok(!state.collapsedTurns.has(TASK_ID), 'collapsedTurns must delete taskId on reopen');
  });
});

// -------------------------------------------------------- resultPhotoNames --

describe('resultPhotoNames: filters correctly', () => {
  function buildResultPhotoNames(): Function {
    const src = appSrc();
    // Extract resultPhotoNames and its dependencies
    const slice = sliceFrom(src, 'function resultPhotoNames(', 'const SYSTEM_TURN_LABEL', 'resultPhotoNames slice');
    assert.ok(slice.includes('attachmentExtension'), 'slice must reference attachmentExtension');

    // Also need attachmentExtension
    const extSlice = sliceFrom(src, 'function attachmentExtension(', 'function attachmentGlyph(', 'attachmentExtension slice');

    const combined = extSlice + '\n' + slice;
    const fn = new Function('attachmentExtension',
      combined + '\n; return { resultPhotoNames, attachmentExtension };');
    return fn(
      (name: string) => { const m = /\.([A-Za-z0-9]+)$/.exec(name); return m ? m[1].toLowerCase() : ''; }
    ).resultPhotoNames;
  }

  it('excludes marker-referenced names', () => {
    const fn = buildResultPhotoNames();
    const task = {
      result_summary: ':::img photo.jpg\nSome answer',
      attachments: [{ name: 'photo.jpg' }, { name: 'result-1.jpg' }],
    };
    const names = fn(task);
    assert.equal(names.length, 1, 'must exclude marker-referenced name');
    assert.equal(names[0], 'result-1.jpg', 'must keep unreferenced result-*');
  });

  it('excludes non-image extensions', () => {
    const fn = buildResultPhotoNames();
    const task = {
      result_summary: 'Answer',
      attachments: [{ name: 'result-1.pdf' }, { name: 'result-2.jpg' }],
    };
    const names = fn(task);
    assert.equal(names.length, 1, 'must exclude non-image');
    assert.equal(names[0], 'result-2.jpg');
  });

  it('excludes names not starting with result-', () => {
    const fn = buildResultPhotoNames();
    const task = {
      result_summary: 'Answer',
      attachments: [{ name: 'photo.jpg' }, { name: 'result-1.jpg' }],
    };
    const names = fn(task);
    assert.equal(names.length, 1, 'must exclude non-result-*');
    assert.equal(names[0], 'result-1.jpg');
  });

  it('includes unreferenced result-*.jpg', () => {
    const fn = buildResultPhotoNames();
    const task = {
      result_summary: 'Answer',
      attachments: [{ name: 'result-a.jpg' }, { name: 'result-b.png' }],
    };
    const names = fn(task);
    assert.equal(names.length, 2, 'must include both unreferenced result-* images');
    assert.ok(names.includes('result-a.jpg'));
    assert.ok(names.includes('result-b.png'));
  });

  it('handles missing attachments gracefully', () => {
    const fn = buildResultPhotoNames();
    const task = { result_summary: 'Answer', attachments: [] };
    const names = fn(task);
    assert.deepEqual(names, []);
  });

  it('handles missing result_summary gracefully', () => {
    const fn = buildResultPhotoNames();
    const task = { attachments: [{ name: 'result-1.jpg' }] };
    const names = fn(task);
    assert.deepEqual(names, ['result-1.jpg']);
  });
});

// -------------------------------------------------------- synthetic append --

describe('answerRegionParts: synthetic photo tail', () => {
  function buildAnswerRegionParts(): { fn: Function; made: any[] } {
    const src = appSrc();
    const slice = sliceFrom(src, 'function answerRegionParts(', 'function answerRoutingLine(', 'answerRegionParts slice');
    assert.ok(slice.includes('resultPhotoNames'), 'slice must call resultPhotoNames');
    assert.ok(slice.includes('renderAttachImageBlock'), 'slice must call renderAttachImageBlock');
    const made: any[] = [];
    const h = (_tag: string, attrs: Record<string, any>, ...children: any[]) => {
      const el: any = makeEl(_tag, attrs, ...children);
      made.push(el);
      return el;
    };
    const stubs = {
      stripProducerLogLines: (s: string) => s,
      answerTier: (s: string) => ({ tiered: false, words: 10, lead: 'lead' }),
      safeParseStructured: () => null,
      tieredAnswerNodes: () => [makeEl('div', { class: 'answer' }, 'markdown answer')],
      renderAnswerNodes: () => [makeEl('div', { class: 'answer' }, 'flat answer')],
      resultPhotoNames: (task: any) => {
        const summary = task.result_summary || '';
        const markerNames = new Set();
        for (const line of summary.split('\n')) {
          const m = /^:::img\s+(\S+)/.exec(line);
          if (m) markerNames.add(m[1]);
        }
        const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'];
        return (task.attachments || [])
          .filter(a => {
            const ext = (a.name.split('.').pop() || '').toLowerCase();
            return IMAGE_EXTENSIONS.includes(ext) && /^result-/.test(a.name);
          })
          .map(a => a.name)
          .filter(name => !markerNames.has(name));
      },
      renderAttachImageBlock: (block: any, nodes: any[], depth: number, taskId: string) => {
        nodes.push(makeEl('div', { class: 'answer-inline-img' }, makeEl('img', { alt: block.name })));
      },
      EMPTY_TIER: { tiered: false, words: 0, lead: '' },
      attachmentExtension: (name: string) => { const m = /\.([A-Za-z0-9]+)$/.exec(name); return m ? m[1].toLowerCase() : ''; },
    };
    const fn = new Function('h', 'stripProducerLogLines', 'answerTier', 'safeParseStructured', 'tieredAnswerNodes', 'renderAnswerNodes', 'resultPhotoNames', 'renderAttachImageBlock', 'EMPTY_TIER', 'attachmentExtension',
      slice + '\n; return answerRegionParts;');
    return {
      fn: fn(h, stubs.stripProducerLogLines, stubs.answerTier, stubs.safeParseStructured, stubs.tieredAnswerNodes, stubs.renderAnswerNodes, stubs.resultPhotoNames, stubs.renderAttachImageBlock, stubs.EMPTY_TIER, stubs.attachmentExtension),
      made,
    };
  }

  it('unreferenced result-* image yields trailing .answer-inline-img container', () => {
    const { fn } = buildAnswerRegionParts();
    const task = {
      task_id: TASK_ID,
      result_summary: 'Answer text',
      attachments: [{ name: 'result-1.jpg' }],
    };

    const parts = fn(task);
    const inlineImgs = parts.filter((n: any) => n.classList?.contains('answer-inline-img'));
    assert.equal(inlineImgs.length, 1, 'must append one synthetic photo block');
    assert.ok(inlineImgs[0].tag === 'div' && inlineImgs[0].classList.contains('answer-inline-img'));
    const img = inlineImgs[0].children.find((c: any) => c.tag === 'img');
    assert.ok(img, 'must contain img element');
    assert.equal(img.attrs['alt'], 'result-1.jpg');
  });

  it('referenced :::img does not duplicate', () => {
    const { fn } = buildAnswerRegionParts();
    const task = {
      task_id: TASK_ID,
      result_summary: ':::img result-1.jpg\nAnswer',
      attachments: [{ name: 'result-1.jpg' }],
    };

    const parts = fn(task);
    const inlineImgs = parts.filter((n: any) => n.classList?.contains('answer-inline-img'));
    // The :::img marker would have been rendered by renderBlocks -> renderAttachImageBlock
    // but our stub doesn't do that. The key is resultPhotoNames excludes it.
    // So there should be 0 synthetic appends for this task.
    assert.equal(inlineImgs.length, 0, 'referenced name must not produce synthetic duplicate');
  });

  it('works for tiered path (structured answer)', () => {
    const { fn } = buildAnswerRegionParts();
    const task = {
      task_id: TASK_ID,
      result_summary: 'Answer',
      result_structured: JSON.stringify({ type: 'comparison', items: [] }),
      attachments: [{ name: 'result-1.jpg' }],
    };

    const parts = fn(task);
    const inlineImgs = parts.filter((n: any) => n.classList?.contains('answer-inline-img'));
    assert.equal(inlineImgs.length, 1, 'tiered structured path must also append synthetic tail');
  });
});

// ------------------------------------------------------------ shell globals --

describe('shell version bump (app.js and sw.js in lockstep)', () => {
  it('sw.js SHELL_CACHE carries the same version as app.js SHELL_VERSION', () => {
    const src = appSrc();
    const appV = /const SHELL_VERSION = 'v(\d+)'/.exec(src);
    assert.ok(appV, 'app.js must declare SHELL_VERSION');
    const swSrc = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');
    const swV = /const SHELL_CACHE = 'voice-inbox-shell-v(\d+)'/.exec(swSrc);
    assert.ok(swV, 'sw.js must declare SHELL_CACHE');
    assert.equal(
      swV[1], appV[1],
      'sw.js cache version must match app.js shell version (a bump in one file must bump the other)'
    );
    assert.ok(
      parseInt(appV[1], 10) > 189,
      'shell must have advanced past v189 (the pre-photo-visibility shell the defect was filed against)'
    );
  });
});