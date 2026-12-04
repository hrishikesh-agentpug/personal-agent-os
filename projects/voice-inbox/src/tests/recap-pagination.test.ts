/**
 * Recap pagination (BRIEF recap-pagination, 2026-10-28) — paginate the
 * "Earlier conversation" fold: 10 turns per page, tail mode (latest first)
 * by default, "From the beginning" switches to head mode, "Jump to latest"
 * switches back.
 *
 * Idiom: slice the REAL functions out of public/app.js (sliceFn, the same
 * harness as phone-fixes.test.ts) and drive them against a fake-h DOM sandbox
 * — earlierRecapSection is reconstructed with stubbed `state`, `h`, `chevron`,
 * `renderEarlierTurnItem`, `recapWindow` and `RECAP_PAGE` collaborators.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, '..', '..');
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

const RECAP_PAGE = 10;

/** Slice a top-level `function <name>(` … matching column-0 `}` (phone-fixes harness). */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

interface FakeNode {
  tag: string;
  className: string;
  attrs: Record<string, string>;
  children: FakeNode[];
  hidden: boolean;
  textContent?: string;
  onclick?: () => void;
  setAttribute(name: string, v: unknown): void;
  replaceChildren(...children: unknown[]): void;
}

/** Minimal fake h() — onclick/aria-* land on the node, replaceChildren + hidden
 *  are supported, setAttribute records into attrs. */
function fakeH(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeNode {
  const el: FakeNode = {
    tag, className: '', attrs: {}, children: [], hidden: false, textContent: '',
    setAttribute(name: string, v: unknown) { this.attrs[name] = v === true ? '' : String(v); },
    replaceChildren(...newChildren: unknown[]) {
      this.children = [];
      for (const c of newChildren.flat()) {
        if (c !== null && c !== undefined && c !== false) this.children.push(c as FakeNode);
      }
    },
  };
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v as string;
    else if (k.startsWith('on') && typeof v === 'function') (el as FakeNode & { onclick: () => void }).onclick = v as () => void;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c !== null && c !== undefined && c !== false) el.children.push(c as FakeNode);
  }
  return el;
}

/** Find all descendant nodes (including self) matching a class. */
function findByClass(el: FakeNode, cls: string): FakeNode[] {
  const out: FakeNode[] = [];
  const classes = cls.split(/\s+/);
  function walk(n: FakeNode) {
    if (!n || typeof n !== 'object') return;
    if (typeof n.className === 'string') {
      const cn = n.className.split(/\s+/);
      if (classes.every((c) => cn.includes(c))) out.push(n);
    }
    for (const c of (n.children || [])) walk(c as FakeNode);
  }
  walk(el);
  return out;
}

interface Paging { mode: 'tail' | 'head'; shown: number }

function makeState(): { expandedRecaps: Set<string>; recapPaging: Map<string, Paging> } {
  return { expandedRecaps: new Set(), recapPaging: new Map() };
}

/** The real recapWindow, sliced from app.js — used both as a collaborator for
 *  earlierRecapSection and directly in the unit tests below. */
const recapWindow: (total: number, mode: 'tail' | 'head', shown: number) =>
  { start: number; end: number; before: number; after: number } =
  new Function(sliceFn(APP_SRC, 'recapWindow') + '\n; return recapWindow;')();

/** Mock renderEarlierTurnItem that records the task_id inside a marker node
 *  so tests can read which turns were rendered, in order. */
function makeRenderItem(): { fn: (task: { task_id: string }) => FakeNode; ids: string[] } {
  const ids: string[] = [];
  const fn = (task: { task_id: string }) => {
    ids.push(task.task_id);
    return fakeH('div', { class: 'recap-item', 'data-task': task.task_id }, task.task_id);
  };
  return { fn, ids };
}

/** Reset the render-item ids list between sub-steps. */
function resetIds(ids: string[]) { ids.length = 0; }

/** Factory: build the REAL earlierRecapSection wired to stubbed collaborators. */
function makeRecap() {
  const state = makeState();
  const renderItem = makeRenderItem();
  const chevron = () => fakeH('svg', null, 'chevron');
  const factory = new Function(
    'state', 'h', 'chevron', 'renderEarlierTurnItem', 'recapWindow', 'RECAP_PAGE',
    sliceFn(APP_SRC, 'earlierRecapSection') + '\n; return { earlierRecapSection };',
  );
  const { earlierRecapSection } = factory(state, fakeH, chevron, renderItem.fn, recapWindow, RECAP_PAGE) as {
    earlierRecapSection: (tasks: FakeTask[], conv: { conversation_id: string }, newestAnswered: unknown) => FakeNode;
  };
  return { state, ids: renderItem.ids, earlierRecapSection };
}

interface FakeTask { task_id: string; }

/** Build N tasks named turn-1 .. turn-N (chronological order). */
function makeTasks(n: number): FakeTask[] {
  const tasks: FakeTask[] = [];
  for (let i = 1; i <= n; i++) tasks.push({ task_id: `turn-${i}` });
  return tasks;
}

/** Extract the rendered task_ids from a painted list, in DOM order. */
function listItemIds(list: FakeNode): string[] {
  return findByClass(list, 'recap-item').map((n) => n.attrs['data-task']);
}

/** Find the first `.recap-pager` row inside a node. */
function findPager(node: FakeNode): FakeNode | null {
  const pagers = findByClass(node, 'recap-pager');
  return pagers.length ? pagers[0] : null;
}

/** Find a button whose textContent matches inside a node. */
function findButton(node: FakeNode, text: string): FakeNode | null {
  function getTextContent(n: FakeNode): string {
    if (typeof n.textContent === 'string' && n.textContent) return n.textContent;
    // Fallback: concatenate string children
    let t = '';
    for (const c of (n.children || [])) {
      if (typeof c === 'string') t += c;
      else if (c && typeof c === 'object' && typeof c.textContent === 'string') t += c.textContent;
      else t += getTextContent(c as FakeNode);
    }
    return t;
  }
  function walk(n: FakeNode): FakeNode | null {
    if (!n || typeof n !== 'object') return null;
    if (n.tag === 'button' && getTextContent(n) === text) return n;
    for (const c of (n.children || [])) {
      const hit = walk(c as FakeNode);
      if (hit) return hit;
    }
    return null;
  }
  return walk(node);
}

/** Count pager buttons (the .recap-pager rows' child buttons) inside the list. */
function pagerButtonCount(list: FakeNode): number {
  const pagers = findByClass(list, 'recap-pager');
  return pagers.length;
}

// --- unit tests: recapWindow --------------------------------------------------

describe('recapWindow', () => {
  it('total 10 shows everything with a full slice (tail and head)', () => {
    // total <= RECAP_PAGE: before=0, after=0, so no controls.
    const t = recapWindow(10, 'tail', 10);
    assert.deepEqual(t, { start: 0, end: 10, before: 0, after: 0 });
    const h = recapWindow(10, 'head', 10);
    assert.deepEqual(h, { start: 0, end: 10, before: 0, after: 0 });
  });

  it('total 11 tail with shown 10: last 10, one before', () => {
    assert.deepEqual(recapWindow(11, 'tail', 10), { start: 1, end: 11, before: 1, after: 0 });
  });

  it('total 0 shows nothing (empty fold)', () => {
    assert.deepEqual(recapWindow(0, 'tail', 10), { start: 0, end: 0, before: 0, after: 0 });
    assert.deepEqual(recapWindow(0, 'head', 10), { start: 0, end: 0, before: 0, after: 0 });
  });

  it('head mode: first N, before=0, after=total-end', () => {
    assert.deepEqual(recapWindow(27, 'head', 10), { start: 0, end: 10, before: 0, after: 17 });
    assert.deepEqual(recapWindow(27, 'head', 20), { start: 0, end: 20, before: 0, after: 7 });
  });

  it('tail mode: last N, before=total-shown, after=0', () => {
    assert.deepEqual(recapWindow(27, 'tail', 10), { start: 17, end: 27, before: 17, after: 0 });
    assert.deepEqual(recapWindow(27, 'tail', 20), { start: 7, end: 27, before: 7, after: 0 });
  });
});

// --- (a) first open shows last 10, "Show 10 earlier", no "Show next" ----------

describe('recap pagination: 27 folded turns (a)', () => {
  it('first open shows the LAST 10 folded turns (18..27), chronological, with "Show 10 earlier" and NO "Show next"', () => {
    const { state, ids, earlierRecapSection } = makeRecap();
    const tasks = makeTasks(27);
    const conv = { conversation_id: 'vi-test' };

    const section = earlierRecapSection(tasks as any, conv as any, null) as FakeNode;
    // Open the recap bar (mirror the bar onclick that showConversation/refresh would trigger).
    state.expandedRecaps.add('vi-test');
    const bar = findByClass(section, 'recap-bar')[0];
    bar.onclick!();

    const list = findByClass(section, 'recap-list')[0];
    resetIds(ids);
    // paintList ran on open — collect the ids it rendered.
    const rendered = listItemIds(list);
    assert.deepEqual(rendered,
      ['turn-18', 'turn-19', 'turn-20', 'turn-21', 'turn-22', 'turn-23', 'turn-24', 'turn-25', 'turn-26', 'turn-27'],
      'first open shows exactly the last 10 folded turns, in chronological order');

    // "Show 10 earlier" control present, "Show next" absent (tail mode).
    assert.ok(findButton(list, 'Show 10 earlier · 17 more'), 'the "Show 10 earlier" button is present');
    assert.equal(findButton(list, 'Show next 10 · 7 more'), null, 'no "Show next" button in tail mode');
    assert.ok(findButton(list, 'From the beginning'), 'the "From the beginning" button is present');
    assert.equal(pagerButtonCount(list), 1, 'exactly one pager row at this window');
  });
});

// --- (b) clicking "Show 10 earlier" → 8..27, then all 27, no pager -----------

describe('recap pagination: Show 10 earlier (b)', () => {
  it('clicking "Show 10 earlier" reveals 8..27 (20 shown); again → all 27, no pager', () => {
    const { state, ids, earlierRecapSection } = makeRecap();
    const tasks = makeTasks(27);
    const conv = { conversation_id: 'vi-test' };

    const section = earlierRecapSection(tasks as any, conv as any, null) as FakeNode;
    state.expandedRecaps.add('vi-test');
    findByClass(section, 'recap-bar')[0].onclick!();

    const list = findByClass(section, 'recap-list')[0];

    // Click 1: turn mode tail, shown 10 → shown 20 → turns 8..27.
    resetIds(ids);
    const btn1 = findButton(list, 'Show 10 earlier · 17 more')!;
    btn1.onclick!();
    assert.deepEqual(listItemIds(list),
      ['turn-8', 'turn-9', 'turn-10', 'turn-11', 'turn-12', 'turn-13', 'turn-14', 'turn-15', 'turn-16', 'turn-17',
       'turn-18', 'turn-19', 'turn-20', 'turn-21', 'turn-22', 'turn-23', 'turn-24', 'turn-25', 'turn-26', 'turn-27'],
      'after first "Show 10 earlier" the window is turns 8..27 (20 shown)');

    // Click 2: shown 20 → shown 30 → all 27, now before=0 → no pager.
    resetIds(ids);
    const btn2 = findButton(list, 'Show 7 earlier')!;
    btn2.onclick!();
    assert.deepEqual(listItemIds(list),
      Array.from({ length: 27 }, (_, i) => `turn-${i + 1}`),
      'after the second click all 27 turns are shown');
    assert.equal(pagerButtonCount(list), 0, 'no pager when everything is revealed');
  });
});

// --- (c) From the beginning → 1..10 + Show next 10; → 1..20; Jump to latest → 18..27

describe('recap pagination: From the beginning (c)', () => {
  it('clicking "From the beginning" from fresh tail → turns 1..10 + "Show next 10"; clicking it → 1..20; "Jump to latest" → 18..27', () => {
    const { state, ids, earlierRecapSection } = makeRecap();
    const tasks = makeTasks(27);
    const conv = { conversation_id: 'vi-test' };

    const section = earlierRecapSection(tasks as any, conv as any, null) as FakeNode;
    state.expandedRecaps.add('vi-test');
    findByClass(section, 'recap-bar')[0].onclick!();
    const list = findByClass(section, 'recap-list')[0];

    // From the beginning: mode head, shown 10 → turns 1..10.
    resetIds(ids);
    const ftb = findButton(list, 'From the beginning')!;
    ftb.onclick!();
    assert.deepEqual(listItemIds(list),
      ['turn-1', 'turn-2', 'turn-3', 'turn-4', 'turn-5', 'turn-6', 'turn-7', 'turn-8', 'turn-9', 'turn-10'],
      'From the beginning shows turns 1..10');
    assert.ok(findButton(list, 'Show 10 next · 17 more'), 'a "Show next 10" control appears in head mode');
    assert.ok(findButton(list, 'Jump to latest'), 'a "Jump to latest" control appears');
    assert.equal(findButton(list, 'Show 10 earlier · 17 more'), null, 'no "Show 10 earlier" in head mode');

    // Show next 10: shown 10 → 20 → turns 1..20.
    resetIds(ids);
    const sn = findButton(list, 'Show 10 next · 17 more')!;
    sn.onclick!();
    assert.deepEqual(listItemIds(list),
      Array.from({ length: 20 }, (_, i) => `turn-${i + 1}`),
      'Show next 10 reveals turns 1..20');

    // Jump to latest: mode tail, shown 10 → turns 18..27.
    resetIds(ids);
    const jl = findButton(list, 'Jump to latest')!;
    jl.onclick!();
    assert.deepEqual(listItemIds(list),
      ['turn-18', 'turn-19', 'turn-20', 'turn-21', 'turn-22', 'turn-23', 'turn-24', 'turn-25', 'turn-26', 'turn-27'],
      'Jump to latest returns to the last 10 (18..27)');
    assert.ok(findButton(list, 'Show 10 earlier · 17 more'), 'Show 10 earlier is back in tail mode');
    assert.equal(findButton(list, 'Show next 10 · 7 more'), null, 'no Show next in tail mode');
    assert.equal(findButton(list, 'Jump to latest'), null, 'no Jump to latest in tail mode');
  });
});

// --- (d) 7 folded → all 7, zero pager buttons ---------------------------------

describe('recap pagination: small fold (d)', () => {
  it('7 folded turns → all 7 shown, zero pager buttons', () => {
    const { state, ids, earlierRecapSection } = makeRecap();
    const tasks = makeTasks(7);
    const conv = { conversation_id: 'vi-test' };

    const section = earlierRecapSection(tasks as any, conv as any, null) as FakeNode;
    state.expandedRecaps.add('vi-test');
    findByClass(section, 'recap-bar')[0].onclick!();
    const list = findByClass(section, 'recap-list')[0];

    resetIds(ids);
    assert.deepEqual(listItemIds(list),
      ['turn-1', 'turn-2', 'turn-3', 'turn-4', 'turn-5', 'turn-6', 'turn-7'],
      'all 7 turns shown when total <= RECAP_PAGE');
    assert.equal(pagerButtonCount(list), 0, 'zero pager buttons when total <= RECAP_PAGE');
  });
});

// --- (e) recapWindow unit edge cases ------------------------------------------

describe('recap pagination: recapWindow edge cases (e)', () => {
  it('total 10: everything shown, no controls needed (before=0, after=0)', () => {
    for (const mode of ['tail', 'head'] as const) {
      const w = recapWindow(10, mode, 10);
      assert.equal(w.before, 0, `total=10 ${mode}: before is 0`);
      assert.equal(w.after, 0, `total=10 ${mode}: after is 0`);
      assert.equal(w.end - w.start, 10, `total=10 ${mode}: full slice`);
    }
  });

  it('total 11: one control-side exists (tail before=1, head after=1)', () => {
    assert.equal(recapWindow(11, 'tail', 10).before, 1);
    assert.equal(recapWindow(11, 'tail', 10).after, 0);
    assert.equal(recapWindow(11, 'head', 10).after, 1);
    assert.equal(recapWindow(11, 'head', 10).before, 0);
  });

  it('total 0: empty window, nothing to show', () => {
    assert.deepEqual(recapWindow(0, 'tail', 10), { start: 0, end: 0, before: 0, after: 0 });
    assert.deepEqual(recapWindow(0, 'head', 10), { start: 0, end: 0, before: 0, after: 0 });
  });

  it('tail shown exceeds total: clamped to full range, before=0', () => {
    assert.deepEqual(recapWindow(5, 'tail', 100), { start: 0, end: 5, before: 0, after: 0 });
  });

  it('head shown exceeds total: clamped to full range, after=0', () => {
    assert.deepEqual(recapWindow(5, 'head', 100), { start: 0, end: 5, before: 0, after: 0 });
  });
});
