/**
 * A1 (2026-11-24; redesigned 2026-12-01, vi-1eda1eb2e7b2) - the to-do section
 * as one quiet checklist card in the Notes idiom (source pins + server data
 * layer). The horizontal chip strip these pins once described is gone: rows
 * are in-flow, nothing floats outside a border, and the list reads top-down.
 *
 * Reads the REAL public/styles.css, public/app.js and public/sw.js (the
 * todos-import.test.ts idiom: pin the shipped source, never a hand copy).
 * Env overrides VI_TODOSTRIP_CSS / VI_TODOSTRIP_JS / VI_TODOSTRIP_SW let the
 * verifier point the pins at known-bad input to prove they can FAIL.
 */

import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const env = (name: string, def: string) => (process.env[name] ? resolve(process.env[name]) : def);
const CSS_SRC = readFileSync(env('VI_TODOSTRIP_CSS', join(PKG_ROOT, 'public', 'styles.css')), 'utf8');
const JS_SRC = readFileSync(env('VI_TODOSTRIP_JS', join(PKG_ROOT, 'public', 'app.js')), 'utf8');
const SW_SRC = readFileSync(env('VI_TODOSTRIP_SW', join(PKG_ROOT, 'public', 'sw.js')), 'utf8');

/** Slice one CSS rule block: from the selector's `{` to the matching `}`
 *  at brace depth 0. The selector is anchored to line start so descendant
 *  rules like `.todo-item.todo-done .todo-toggle` never shadow the real
 *  `.todo-toggle {` block (top-level rules sit at column 0 in styles.css). */
function ruleBlock(css: string, selector: string): string {
  const sel = css.indexOf(`\n${selector} {`);
  assert.notEqual(sel, -1, `selector ${selector} not found in styles.css`);
  const open = css.indexOf('{', sel);
  assert.notEqual(open, -1, `no braces after ${selector}`);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') { depth--; if (depth === 0) return css.slice(open, i + 1); }
  }
  assert.fail(`unbalanced braces in the ${selector} block`);
}

/** Slice one `function NAME(` or `async function NAME(` declaration to the
 *  next top-level function declaration. */
function sliceFn(s: string, name: string): string {
  const mStart = new RegExp(`(?:^|\\n)((?:async )?function ${name}\\()`).exec(s);
  assert.ok(mStart, `function ${name}() not found in public/app.js`);
  const idx = mStart.index + (mStart[0].startsWith('\n') ? 1 : 0);
  const rest = s.slice(idx);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  return m ? rest.slice(0, 1 + m.index) : rest;
}

/** One short top-level function: from its `function NAME(` line to the first
 *  line that is only `}` (sliceFn would run on to the next function and take
 *  whatever module state sits between the two). Line-ending agnostic: the
 *  shipped app.js may carry CRLF. */
function sliceShortFn(s: string, name: string): string {
  const m = new RegExp(`(?:^|\\n)(function ${name}\\()`).exec(s);
  assert.ok(m, `function ${name}() not found in public/app.js`);
  const start = m!.index + (m![0].startsWith('\n') ? 1 : 0);
  const close = /\n}\r?\n/.exec(s.slice(start));
  assert.ok(close, `no closing brace line for ${name}()`);
  return s.slice(start, start + close.index + 3);
}

/** The whole to-do block of styles.css: `.todo-section` through `.todo-submit`
 *  (the compose row closes the block; nothing to-do sits past it). */
function todoCssBlock(css: string): string {
  const start = css.indexOf('.todo-section');
  assert.notEqual(start, -1, '.todo-section not found in styles.css');
  const submit = ruleBlock(css, '.todo-submit');
  return css.slice(start, css.indexOf(submit) + submit.length);
}

/** Compile `migrateLocalTodos` from the real public/app.js inside a sandbox. */
function sandboxMigrate(opts: {
  serverItems: Array<{ id: string; text: string; done: boolean }>;
  storedRaw: string | null;
  apiImpl: (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<unknown>;
}) {
  const fnSrc = sliceFn(JS_SRC, 'migrateLocalTodos');
  const todoState = { loaded: true, items: opts.serverItems.slice() };
  const store: Record<string, string> = {};
  if (opts.storedRaw !== null) store['vi.todos'] = opts.storedRaw;
  const localStorageStub = {
    getItem: (k: string) => (k in store ? store[k] : null),
    removeItem: (k: string) => { delete store[k]; },
  };
  let rendered = 0;
  const factory = new Function(
    'LS_TODOS',
    'TODO_TEXT_MAX',
    'TODO_MAX',
    'todoState',
    'api',
    'localStorage',
    'renderTodoStripIntoDom',
    `${fnSrc}\n; return migrateLocalTodos;`,
  );
  const fn = factory(
    'vi.todos',
    500,
    200,
    todoState,
    opts.apiImpl,
    localStorageStub,
    () => { rendered++; },
  ) as () => Promise<boolean>;
  return { fn, todoState, store, getRendered: () => rendered };
}

// ---- T17/T18 sandbox: the REAL to-do renderer against stubs ---------------

type StubListener = (...args: unknown[]) => void;

/** The least DOM a render needs: tag, attributes, children, an input's value
 *  and disabled flag, the event listeners the renderer registers, and the
 *  no-op methods it calls. */
type StubNode = {
  tag: string;
  attrs: Record<string, unknown>;
  children: unknown[];
  value: string;
  disabled: boolean;
  listeners: Record<string, StubListener>;
  append(...kids: unknown[]): void;
  addEventListener(type: string, fn: StubListener): void;
  focus(): void;
};

function stubNode(tag: string, attrs: Record<string, unknown> | null, ...kids: unknown[]): StubNode {
  return {
    tag, attrs: attrs || {}, children: kids.filter((k) => k !== null && k !== undefined),
    value: '', disabled: Boolean(attrs && attrs.disabled), listeners: {},
    append(...more: unknown[]) { this.children.push(...more); },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    focus() {},
  };
}

/** Collect every stub node under `node`, depth-first, `node` included. */
function stubWalk(node: unknown, out: StubNode[] = []): StubNode[] {
  if (!node || typeof node !== 'object') return out;
  const n = node as StubNode;
  if (!Array.isArray(n.children)) return out;
  out.push(n);
  for (const child of n.children) stubWalk(child, out);
  return out;
}

/** The node of `tree` whose class attribute is exactly `cls`. */
function stubOfClass(tree: unknown, cls: string): StubNode {
  const hit = stubWalk(tree).find((n) => n.attrs.class === cls);
  assert.ok(hit, `no node with class "${cls}" in the rendered card`);
  return hit!;
}

/** The REAL todoSignature, over a to-do state of its own. */
function stubTodoSignature(items: Array<{ id: string; text: string; done: boolean }>) {
  return new Function('todoState', 'todoCollapsedPref', 'todoShowAll', `return (${sliceFn(JS_SRC, 'todoSignature')});`)(
    { loaded: true, items }, () => false, false,
  ) as () => string;
}

/** Compile the REAL renderTodoSection with its free names bound to stubs.
 *  `recorder: 'none'` is a device with no recorder (the shared recorder
 *  returns null). `fieldOnPage: false` is a section that is folded away or
 *  off-screen when the transcript arrives: the page has no to-do field.
 *  `liveInput` / `liveSubmit` stand for the field and + button that are in
 *  the page NOW — deliberately not the nodes this render built. Repeated
 *  render() calls share one card state, as in the app. */
function sandboxTodoSection(opts: {
  items: Array<{ id: string; text: string; done: boolean }>;
  recorder: 'live' | 'none';
  fieldOnPage: boolean;
}) {
  const recorderCalls: Array<[string, string, unknown]> = [];
  const added: string[] = [];
  const liveInput = stubNode('input', { class: 'field todo-input' });
  const liveSubmit = stubNode('button', { class: 'todo-submit', disabled: true });
  const document = {
    querySelector: (sel: string) => {
      if (!opts.fieldOnPage) return null;
      if (sel === '.todo-section .todo-input') return liveInput;
      if (sel === '.todo-section .todo-submit') return liveSubmit;
      return null;
    },
  };
  const stepRecorderControls = opts.recorder === 'none' ? null
    : (key: string, title: string, onTranscript: unknown) => {
      recorderCalls.push([key, title, onTranscript]);
      return {
        btn: stubNode('button', { class: 'mic-btn' }),
        status: stubNode('span', { class: 'wizard-rec-status' }),
      };
    };
  const noop = () => {};
  const names = [
    'h', 'todoState', 'todoCollapsedPref', 'todoSetCollapsedPref', 'todoShowAll', 'TODO_VISIBLE_ROWS',
    'TODO_TEXT_MAX', 'todoChevronIcon', 'todoPlusIcon', 'checkIcon', 'crossIcon', 'toggleTodo', 'deleteTodo',
    'clearCompletedTodos', 'renderTodoStripIntoDom', 'todoRefocus', 'addTodo', 'document', 'stepRecorderControls', 'confirm',
    'todoDraft', 'todoRenderedSig', 'todoSignature',
  ];
  const values = [
    stubNode, { items: opts.items }, () => false, noop, false, 5, 500, () => null, () => null, () => null,
    () => null, noop, noop, noop, noop, noop, (text: string) => { added.push(text); }, document, stepRecorderControls, () => true,
    '', null, stubTodoSignature(opts.items),
  ];
  const render = new Function(...names, `return (${sliceFn(JS_SRC, 'renderTodoSection')});`)(...values) as () => unknown;
  /** The transcript handler this render handed the recorder (undefined when it asked for none). */
  const onTranscript = () => recorderCalls[0]?.[2] as ((text: string) => void) | undefined;
  return { render, recorderCalls, added, liveInput, liveSubmit, onTranscript };
}

/** The REAL todoSignature, renderTodoSection and renderTodoStripIntoDom in
 *  ONE sandbox, so they share one to-do state, one fold state and one
 *  "what the card was built from" — as in the app. `page.sections` is the
 *  to-do card on the page (empty while the operator is away from the list);
 *  every card the refresh puts there lands in `replaced`. */
function sandboxTodoRefresh(items: Array<{ id: string; text: string; done: boolean }>) {
  const view = { collapsed: false };
  const replaced: StubNode[] = [];
  const page = {
    sections: [] as Array<{ replaceWith(node: StubNode): void }>,
    querySelector: () => null,
    querySelectorAll: (sel: string) => (sel === '.todo-section' ? page.sections : []),
  };
  const noop = () => {};
  const names = [
    'h', 'todoState', 'todoCollapsedPref', 'todoSetCollapsedPref', 'todoShowAll', 'TODO_VISIBLE_ROWS',
    'TODO_TEXT_MAX', 'todoChevronIcon', 'todoPlusIcon', 'checkIcon', 'crossIcon', 'toggleTodo', 'deleteTodo',
    'clearCompletedTodos', 'todoRefocus', 'addTodo', 'document', 'stepRecorderControls', 'confirm', 'todoDraft', 'todoRenderedSig', 'state',
  ];
  const values = [
    stubNode, { loaded: true, items }, () => view.collapsed, noop, false, 5, 500, () => null, () => null, () => null,
    () => null, noop, noop, noop, noop, noop, page, null, () => true, '', null, { capture: null },
  ];
  const api = new Function(...names,
    `${sliceFn(JS_SRC, 'todoSignature')}\n${sliceFn(JS_SRC, 'renderTodoSection')}\n${sliceFn(JS_SRC, 'renderTodoStripIntoDom')}\n`
    + 'return { renderTodoSection, renderTodoStripIntoDom, showAll(v) { todoShowAll = v; }, capture(v) { state.capture = v; } };')(...values) as {
      renderTodoSection: () => unknown;
      renderTodoStripIntoDom: () => void;
      showAll(value: boolean): void;
      capture(value: unknown): void;
    };
  return { ...api, page, replaced, view, last: () => replaced[replaced.length - 1] };
}

// ---- T22-T27 sandboxes ------------------------------------------------------

/** Rows of a rendered card that are to-do rows (open or done). */
function cardRows(card: unknown): StubNode[] {
  return stubWalk(card).filter((n) => String(n.attrs.class).split(' ').includes('todo-item'));
}

/** The text of a to-do row: the row is [tick button, text, delete button]. */
function rowText(row: StubNode): string {
  return String((row.children[1] as StubNode).children[0]);
}

/** What the fold row's button says ('Show all 6' / 'Show less'), null when the list has no fold row. */
function cardFoldLabel(card: unknown): string | null {
  const button = stubWalk(card).find((n) => n.attrs.class === 'todo-more-btn');
  return button ? String(button.children[0]) : null;
}

/** Let every promise the add started settle (the save answer, then the re-render). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

type TodoItem = { id: string; text: string; done: boolean };

/** The REAL todoSignature, renderTodoSection, renderTodoStripIntoDom, addTodo
 *  and todoBringIntoView in ONE sandbox, so an add runs the whole path the app
 *  runs: the fold, the unsent text, the card on the page (every rebuilt card
 *  lands in `replaced`) and the save. `save(text, session)` is what the server
 *  answers; `session.token` is the sign-in the page holds; `refresh(list)`
 *  is the list a routine refresh brings while a save is still on its way. */
function sandboxTodoAdd(
  items: TodoItem[],
  save: (text: string, session: { token: string | null }) => Promise<unknown>,
  start: { draft?: string; showAll?: boolean } = {},
) {
  const replaced: StubNode[] = [];
  const scrolled: string[] = [];
  const notices: string[] = [];
  const session = { token: 'token-of-a' as string | null };
  let onPage: StubNode | null = null;
  const page = {
    sections: [{ replaceWith: (node: StubNode) => { onPage = node; replaced.push(node); } }] as Array<{ replaceWith(node: StubNode): void }>,
    querySelector: (sel: string) => {
      const m = /^\.todo-section \.todo-item\[data-todo-id="([^"]+)"\]$/.exec(sel);
      const row = m && onPage ? stubWalk(onPage).find((n) => n.attrs['data-todo-id'] === m[1]) : undefined;
      return row ? { scrollIntoView: () => { scrolled.push(sel); } } : null;
    },
    querySelectorAll: (sel: string) => (sel === '.todo-section' ? page.sections : []),
  };
  const noop = () => {};
  const api = async (path: string, init?: { method?: string; body?: string }) => {
    assert.equal(path + ' ' + (init && init.method), '/todos POST', 'the save is one POST to /todos');
    return save(String(JSON.parse(init!.body!).text), session);
  };
  const names = [
    'h', 'todoState', 'todoCollapsedPref', 'todoSetCollapsedPref', 'todoShowAll', 'TODO_VISIBLE_ROWS',
    'TODO_TEXT_MAX', 'TODO_MAX', 'todoChevronIcon', 'todoPlusIcon', 'checkIcon', 'crossIcon', 'toggleTodo', 'deleteTodo',
    'clearCompletedTodos', 'todoRefocus', 'document', 'stepRecorderControls', 'confirm', 'todoDraft', 'todoRenderedSig', 'state',
    'getToken', 'api', 'showNotice',
  ];
  const values = [
    stubNode, { loaded: true, items }, () => false, noop, Boolean(start.showAll), 5, 500, 200, () => null, () => null, () => null,
    () => null, noop, noop, noop, noop, page, null, () => true, start.draft || '', null, { capture: null },
    () => session.token, api, (text: string) => { notices.push(text); },
  ];
  if (values.length !== names.length) throw new Error(`sandboxTodoAdd: ${names.length} names but ${values.length} values`);
  type Card = { showAll: boolean; draft: string; items: TodoItem[] };
  const sb = new Function(...names,
    `${sliceFn(JS_SRC, 'todoSignature')}\n${sliceFn(JS_SRC, 'renderTodoSection')}\n${sliceFn(JS_SRC, 'renderTodoStripIntoDom')}\n`
    + `${sliceShortFn(JS_SRC, 'addTodo')}\n${sliceShortFn(JS_SRC, 'todoBringIntoView')}\n`
    + 'return { renderTodoSection, renderTodoStripIntoDom, addTodo, setDraft(v) { todoDraft = v; },'
    + '  refresh(list) { todoState.items = list; todoState.loaded = true; renderTodoStripIntoDom(); },'
    + '  now() { return { showAll: todoShowAll, draft: todoDraft, items: todoState.items }; } };')(...values) as {
      renderTodoSection(): unknown;
      renderTodoStripIntoDom(): void;
      addTodo(text: string): boolean;
      setDraft(value: string): void;
      refresh(list: TodoItem[]): void;
      now(): Card;
    };
  const box = () => stubOfClass(onPage, 'field todo-input');
  const plus = () => stubOfClass(onPage, 'todo-submit');
  // The card on the page lives out here, where the page stub can see it too.
  return { ...sb, mount(node: StubNode) { onPage = node; }, replaced, scrolled, notices, session, box, plus, card: () => onPage };
}

/** A stub node with what the record button's paint and handlers use. */
function stubRecNode(tag: string, attrs: Record<string, unknown> | null = {}, ...kids: unknown[]): StubNode {
  const n = stubNode(tag, attrs, ...kids);
  return Object.assign(n, {
    title: '', textContent: '',
    setAttribute(name: string, value: unknown) { n.attrs[name] = value; },
    replaceChildren(...children: unknown[]) { n.children = children; },
  });
}

/** The REAL record button (stepRecorderControls with the real paint and timer
 *  line) over a stub microphone. `gum` counts what was asked of the
 *  microphone; `openGum()` lets every pending request succeed and
 *  `gum.failNext = true` makes the next one fail. `opened` lists every stream
 *  handed out, each with a `track` that counts its stops. `fails.construct`
 *  / `fails.start` make the next recorder fail to be built / to start. */
function sandboxRecorder() {
  type Track = { stops: number; stop(): void };
  type Stream = { track: Track; getTracks: () => Track[] };
  const gum = { calls: 0, recorders: 0, pending: [] as Array<(stream: Stream) => void>, failNext: false };
  const fails = { construct: false, start: false };
  const opened: Stream[] = [];
  class StubRecorder {
    static last: StubRecorder | null = null;
    started = false;
    stopped = false;
    stream!: Stream;
    handlers: Record<string, Array<() => void>> = {};
    constructor(stream: Stream) {
      if (fails.construct) { fails.construct = false; throw new Error('NotSupportedError: no recorder for this stream'); }
      this.stream = stream;
      gum.recorders += 1;
      StubRecorder.last = this;
    }
    addEventListener(type: string, fn: () => void) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
    start() {
      if (fails.start) { fails.start = false; throw new Error('InvalidStateError: cannot start'); }
      this.started = true;
    }
    stop() {
      if (this.stopped) throw new Error('InvalidStateError: recorder already stopped');
      this.stopped = true;
      queueMicrotask(() => (this.handlers.stop || []).forEach((fn) => fn()));
    }
  }
  const active = new Map<string, { rec: StubRecorder; [key: string]: unknown }>();
  const surfaces = new Map<string, Record<string, unknown>>();
  const askMicrophone = (): Promise<Stream> => {
    gum.calls += 1;
    if (gum.failNext) { gum.failNext = false; return Promise.reject(new Error('NotAllowedError')); }
    return new Promise<Stream>((resolve) => { gum.pending.push(resolve); });
  };
  const names = ['h', 'MediaRecorder', 'navigator', 'stepRecActive', 'stepRecSurface', 'recordTicker', 'stopIcon', 'micMark', 'stepRecorderTranscribe'];
  const values = [
    stubRecNode, StubRecorder, { mediaDevices: { getUserMedia: askMicrophone } }, active, surfaces,
    () => () => {}, () => null, () => null, async () => null,
  ];
  const build = (key: string) => {
    const stepRecorderControls = new Function(...names,
      `${sliceShortFn(JS_SRC, 'recordButtonPaint')}\n${sliceShortFn(JS_SRC, 'recordElapsedText')}\n${sliceFn(JS_SRC, 'stepRecorderControls')}\n`
      + 'return stepRecorderControls;')(...values) as (key: string, title: string, onTranscript: () => void) => { btn: StubNode; status: StubNode & { textContent: string } };
    return stepRecorderControls(key, 'Record a to-do', () => {});
  };
  const failNextGum = () => { gum.failNext = true; };
  const openGum = () => {
    gum.pending.splice(0).forEach((resolve) => {
      const track: Track = {
        stops: 0,
        stop() { track.stops += 1; },
      };
      const stream: Stream = { track, getTracks: () => [track] };
      opened.push(stream);
      resolve(stream);
    });
  };
  return { build, gum, active, failNextGum, openGum, fails, opened };
}

describe('A1 - to-do checklist card (public/styles.css, app.js, sw.js)', () => {
  it('T1: .todo-list is a vertical list, not a sideways scroller', () => {
    const b = ruleBlock(CSS_SRC, '.todo-list');
    assert.ok(b.includes('flex-direction: column'), '.todo-list must stack rows vertically');
    assert.ok(b.includes('list-style: none'), 'the list drops its bullets');
    for (const banned of ['flex-direction: row', 'overflow-x: auto', '-webkit-overflow-scrolling', 'gap: 6px']) {
      assert.ok(!b.includes(banned), `.todo-list must NOT contain "${banned}"`);
    }
  });

  it('T2: .todo-item is an in-flow row (flex, centred, 10px gap, 44px, 4px 0 padding)', () => {
    const b = ruleBlock(CSS_SRC, '.todo-item');
    for (const need of ['display: flex', 'align-items: center', 'gap: 10px', 'min-height: 44px', 'padding: 4px 0']) {
      assert.ok(b.includes(need), `.todo-item must contain "${need}"`);
    }
    for (const banned of ['position: absolute', 'position: relative', 'flex: 0 0', 'min-height: 36px', 'align-items: flex-start']) {
      assert.ok(!b.includes(banned), `.todo-item must NOT contain "${banned}" (the fixed-width card is gone)`);
    }
  });

  it('T3: .todo-text is one ellipsised line and .todo-expanded unfolds it', () => {
    const b = ruleBlock(CSS_SRC, '.todo-text');
    for (const need of ['flex: 1', 'min-width: 0', 'font-size: 15px', 'white-space: nowrap', 'overflow: hidden', 'text-overflow: ellipsis']) {
      assert.ok(b.includes(need), `.todo-text must contain "${need}"`);
    }
    for (const banned of ['-webkit-line-clamp', 'word-break:']) {
      assert.ok(!b.includes(banned), `.todo-text must NOT contain "${banned}"`);
    }
    const expanded = ruleBlock(CSS_SRC, '.todo-item.todo-expanded .todo-text');
    assert.ok(expanded.includes('white-space: normal'), 'an expanded row wraps');
    assert.ok(expanded.includes('overflow-wrap: anywhere'), 'a long token still breaks when expanded');
  });

  it('T4: .todo-toggle is a 32px hit area around a 20px 2px ring, in flow', () => {
    const b = ruleBlock(CSS_SRC, '.todo-toggle');
    assert.ok(b.includes('width: 32px; height: 32px'), 'toggle hit area is 32px square');
    assert.ok(b.includes('display: grid'), 'toggle centres its glyph on the ring');
    assert.ok(b.includes('place-items: center'), 'toggle centres its glyph on the ring');
    for (const banned of ['position: absolute', 'top: -']) {
      assert.ok(!b.includes(banned), `.todo-toggle must NOT contain "${banned}" (nothing floats off the row)`);
    }
    const ring = ruleBlock(CSS_SRC, '.todo-toggle::before');
    assert.ok(ring.includes('width: 20px; height: 20px'), 'the circle is 20px');
    assert.ok(ring.includes('border: 2px solid var(--ring)'), 'the open circle rides the ring token');
    assert.ok(ring.includes('border-radius: var(--r-full)'), 'the circle is round (no px radius)');
    const done = ruleBlock(CSS_SRC, '.todo-item.todo-done .todo-toggle::before');
    assert.ok(done.includes('background: var(--accent)'), 'a done circle fills with the accent');
    assert.ok(done.includes('border-color: var(--accent)'), 'a done circle drops its ring');
  });

  it('T5: header and add row are flat rows inside the one card (no own bands)', () => {
    const header = ruleBlock(CSS_SRC, '.todo-header');
    for (const need of ['display: flex', 'align-items: center', 'min-height: 40px']) {
      assert.ok(header.includes(need), `.todo-header must contain "${need}"`);
    }
    for (const banned of ['background:', 'border-bottom']) {
      assert.ok(!header.includes(banned), `.todo-header must NOT contain "${banned}" (no second surface)`);
    }
    const add = ruleBlock(CSS_SRC, '.todo-add');
    for (const need of ['display: flex', 'align-items: center', 'gap: 8px', 'margin-top: 6px']) {
      assert.ok(add.includes(need), `.todo-add must contain "${need}"`);
    }
    for (const banned of ['background:', 'border-top', 'padding: 8px 12px']) {
      assert.ok(!add.includes(banned), `.todo-add must NOT contain "${banned}" (the add row is part of the card)`);
    }
  });

  it('T6: .todo-section is one card — pad margin, r-md radius, 4px 12px 10px padding', () => {
    const b = ruleBlock(CSS_SRC, '.todo-section');
    for (const need of [
      'margin: 0 var(--pad) 12px',
      'padding: 4px 12px 10px',
      'background: var(--raised)',
      'border: 1px solid var(--hairline)',
      'border-radius: var(--r-md)',
    ]) {
      assert.ok(b.includes(need), `.todo-section must contain "${need}"`);
    }
    for (const banned of ['16px', 'overflow: hidden']) {
      assert.ok(!b.includes(banned), `.todo-section must NOT contain "${banned}"`);
    }
  });

  it('T7: sw.js rides the current shell cache and drops stale cache names', () => {
    const appV = /^const SHELL_VERSION = 'v(\d+)';$/m.exec(JS_SRC)?.[1];
    const swV = /^const SHELL_CACHE = 'voice-inbox-shell-v(\d+)';$/m.exec(SW_SRC)?.[1];
    assert.ok(appV && swV, 'SHELL_VERSION / SHELL_CACHE lines resolve');
    assert.equal(swV, appV, 'the shell cache rides the current app.js shell version');
    const stale = (SW_SRC.match(/voice-inbox-shell-v\d+/g) ?? []).filter((n) => n !== `voice-inbox-shell-v${swV}`);
    assert.deepEqual(stale, [], 'no stale shell-cache name remains (any version older than the current)');
    assert.equal((SW_SRC.match(new RegExp(`^// v${swV}:`, 'gm')) ?? []).length, 1,
      'exactly one changelog line for the current shell version');
  });

  it('T8: renderTodoSection still builds the list and titles the row text', () => {
    const fn = sliceFn(JS_SRC, 'renderTodoSection');
    assert.ok(fn.includes("'todo-list'"), 'the ul.todo-list is still built');
    assert.ok(fn.includes("role: 'list'"), 'the list role is still set');
    assert.ok(fn.includes('title: todo.text'), 'the .todo-text span carries title: todo.text');
  });

  it('T9: no CSS color literal anywhere in the to-do block (tokens only)', () => {
    const b = todoCssBlock(CSS_SRC);
    assert.doesNotMatch(b, /#[0-9a-fA-F]{3,8}\b/, 'no hex color literals in the to-do block');
    assert.ok(!b.includes('rgb('), 'no rgb() literals in the to-do block');
  });

  it('T10: data layer is server-backed (mutations call api(), never write vi.todos to localStorage)', () => {
    for (const fnName of ['fetchTodos', 'addTodo', 'toggleTodo', 'deleteTodo', 'clearCompletedTodos']) {
      const fn = sliceFn(JS_SRC, fnName);
      assert.ok(fn.includes('api('), `${fnName} must call api()`);
      assert.ok(!fn.includes('localStorage.setItem'), `${fnName} must never write localStorage`);
    }
    assert.ok(!JS_SRC.includes('localStorage.setItem(LS_TODOS'), 'app.js must never write LS_TODOS again');
    assert.ok(sliceFn(JS_SRC, 'pollTick').includes('fetchTodos'), 'pollTick must refresh todos');
  });

  it('T11: migrateLocalTodos merges by exact text, skips server dupes, preserves done, clears key on success', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    let nextId = 1;
    const sb = sandboxMigrate({
      serverItems: [{ id: 'td-000000000001', text: 'Already on server', done: false }],
      storedRaw: JSON.stringify([
        { id: 'old-1', text: 'Already on server', done: true },
        { id: 'old-2', text: 'Buy milk', done: false },
        { id: 'old-3', text: 'Renew passport', done: true },
        { bad: true },
      ]),
      apiImpl: async (path, init) => {
        const body = init?.body ? JSON.parse(init.body) : undefined;
        const method = init?.method || 'GET';
        calls.push({ path, method, body });
        if (method === 'POST' && path === '/todos') {
          const id = `td-0000000000a${nextId++}`;
          return { ok: true, todo: { id, text: body.text, done: false, createdAt: 'Z', updatedAt: 'Z' } };
        }
        if (method === 'PATCH') {
          const id = path.split('/').pop()!;
          return { ok: true, todo: { id, text: 'Renew passport', done: Boolean(body.done), createdAt: 'Z', updatedAt: 'Z' } };
        }
        throw new Error('unexpected call');
      },
    });
    const ok = await sb.fn();
    assert.equal(ok, true);
    assert.deepEqual(calls, [
      { path: '/todos', method: 'POST', body: { text: 'Buy milk' } },
      { path: '/todos', method: 'POST', body: { text: 'Renew passport' } },
      { path: '/todos/td-0000000000a2', method: 'PATCH', body: { done: true } },
    ]);
    assert.equal('vi.todos' in sb.store, false, 'vi.todos must be removed after full migration');
    assert.deepEqual(
      sb.todoState.items.map((t) => ({ text: t.text, done: t.done })),
      [
        { text: 'Already on server', done: false },
        { text: 'Buy milk', done: false },
        { text: 'Renew passport', done: true },
      ],
    );
    assert.equal(sb.getRendered(), 1);
  });

  it('T12: migrateLocalTodos keeps vi.todos in localStorage on any API failure', async () => {
    const original = JSON.stringify([{ id: 'old-1', text: 'Retry me', done: false }]);
    const sb = sandboxMigrate({
      serverItems: [],
      storedRaw: original,
      apiImpl: async () => {
        throw new Error('offline');
      },
    });
    const ok = await sb.fn();
    assert.equal(ok, false);
    assert.equal(sb.store['vi.todos'], original, 'vi.todos must be preserved for retry on next boot');
  });

  it('T13: rows are separated by hairlines and nothing floats out of flow', () => {
    const block = todoCssBlock(CSS_SRC);
    assert.ok(!block.includes('position: absolute'), 'no to-do control is taken out of flow');
    const sep = ruleBlock(CSS_SRC, '.todo-item + .todo-item');
    assert.ok(sep.includes('border-top: 1px solid var(--hairline)'), 'each row after the first opens with a hairline');
  });

  it('T14: .todo-delete is a quiet 32px in-flow hit area', () => {
    const b = ruleBlock(CSS_SRC, '.todo-delete');
    for (const need of ['display: inline-flex', 'width: 32px; height: 32px', 'background: none', 'color: var(--faint)']) {
      assert.ok(b.includes(need), `.todo-delete must contain "${need}"`);
    }
    for (const banned of ['position: absolute', 'top: -', 'right: 10px']) {
      assert.ok(!b.includes(banned), `.todo-delete must NOT contain "${banned}"`);
    }
  });

  it('T15: the add row is the Notes compose idiom (pill field + 44px round submit)', () => {
    const input = ruleBlock(CSS_SRC, '.todo-input');
    for (const need of ['min-height: 44px', 'padding: 0 16px', 'font-size: 16px',
      'border: 1px solid var(--hairline)', 'border-radius: calc(var(--r-md) * 2)']) {
      assert.ok(input.includes(need), `.todo-input must contain "${need}"`);
    }
    const submit = ruleBlock(CSS_SRC, '.todo-submit');
    for (const need of ['width: 44px; height: 44px', 'background: var(--accent)',
      'color: var(--on-accent)', 'border-radius: var(--r-full)']) {
      assert.ok(submit.includes(need), `.todo-submit must contain "${need}"`);
    }
    for (const banned of ['padding: 11px 16px', 'border-radius: var(--r-md)']) {
      assert.ok(!submit.includes(banned), `.todo-submit must NOT contain "${banned}" (no second wide button)`);
    }
  });

  it('T16: the renderer orders open before done, folds past five, and keeps its own collapse key', () => {
    const fn = sliceFn(JS_SRC, 'renderTodoSection');
    assert.ok(fn.includes('openItems.concat(doneItems)'), 'open items render before the done ones');
    assert.ok(fn.includes('TODO_VISIBLE_ROWS'), 'the fold caps the list at a named row count');
    assert.ok(fn.includes('ordered.length > TODO_VISIBLE_ROWS'), 'the fold row appears only past the cap');
    assert.ok(fn.includes("'Show all ' + ordered.length"), 'the fold row names the full count');
    assert.ok(fn.includes("'Show less'"), 'the fold row can be undone');
    assert.ok(fn.includes("'Nothing to do. Add one below.'"), 'the empty state says where to add one');
    assert.ok(fn.includes("'aria-expanded'"), 'the collapse toggle reports its state');
    assert.ok(fn.includes("'Collapse to-dos'") && fn.includes("'Expand to-dos'"), 'the collapse toggle is named both ways');
    assert.ok(JS_SRC.includes("const TODO_VISIBLE_ROWS = 5;"), 'five rows show before the fold');
    assert.ok(JS_SRC.includes("const LS_TODO_COLLAPSED = 'vi.todos.collapsed';"),
      'the collapse preference has a key of its own');
    const setter = sliceFn(JS_SRC, 'todoSetCollapsedPref');
    assert.ok(setter.includes('localStorage.setItem(LS_TODO_COLLAPSED'),
      'the collapse preference persists under that key');
    assert.ok(!setter.includes('LS_TODOS'), 'the preference key is never the to-do data key');
  });

  it('T17: the add row has a record button — a dictated to-do goes straight onto the list unless text is already typed', () => {
    const items = [
      { id: 'td-1', text: 'Book the annual check-up', done: false },
      { id: 'td-2', text: 'Pay the maintenance bill', done: false },
      { id: 'td-3', text: 'Renew the parking pass', done: true },
    ];
    // A device with a recorder, the field on the page.
    const live = sandboxTodoSection({ items, recorder: 'live', fieldOnPage: true });
    let tree: unknown;
    assert.doesNotThrow(() => { tree = live.render(); },
      'rendering the card with a recorder must not throw');
    assert.deepEqual(live.recorderCalls.map((c) => [c[0], c[1]]), [['todo-add', 'Record a to-do']],
      'the add row asks the shared recorder for one control, keyed todo-add');
    assert.equal(typeof live.onTranscript(), 'function', 'the recorder is handed the transcript handler');
    // The row: .todo-add > [.todo-field.has-rec > [field, mic, status], button.todo-submit]
    const nodes = stubWalk(tree);
    const addRow = nodes.find((n) => n.attrs.class === 'todo-add');
    assert.ok(addRow, 'the add row is built');
    assert.deepEqual(addRow!.children.map((c) => (c as StubNode).attrs.class), ['todo-field has-rec', 'todo-submit'],
      'the add row is the wrapped field, then the + button');
    const field = nodes.find((n) => n.attrs.class === 'todo-field has-rec');
    assert.ok(field, 'the field wrapper carries has-rec when the recorder exists');
    assert.deepEqual(field!.children.map((c) => (c as StubNode).attrs.class),
      ['field todo-input', 'mic-btn', 'wizard-rec-status'],
      'the wrapper holds the field, the mic button and the recorder status');
    // Box empty: the dictated to-do goes straight onto the list, with no check.
    assert.equal(live.liveInput.value, '', 'the field on the page starts empty');
    live.onTranscript()!('  buy milk  ');
    assert.deepEqual(live.added, ['buy milk'], 'a dictated to-do with an empty box is added at once, trimmed');
    assert.equal(live.liveInput.value, '', 'the box stays empty');
    assert.equal(live.liveSubmit.disabled, true, 'and + stays off');
    // Text already typed: the take completes it in the box for review.
    live.liveInput.value = 'Call ';
    live.onTranscript()!('the bank');
    assert.equal(live.liveInput.value, 'Call the bank', 'with text typed, the take joins it in the box');
    assert.equal(live.liveSubmit.disabled, false, 'the + button turns on');
    assert.equal(live.added.length, 1, 'and nothing is added before the operator taps +');
    live.onTranscript()!('   ');
    assert.equal(live.liveInput.value, 'Call the bank', 'an empty transcript changes nothing');
    assert.equal(live.added.length, 1, 'and adds nothing');
    live.onTranscript()!('x'.repeat(600));
    assert.equal(live.liveInput.value.length, 500, 'the box never exceeds the to-do text limit');
    // A long dictated to-do with an empty box is cut to that limit, not dropped.
    live.liveInput.value = '';
    live.onTranscript()!('y'.repeat(600));
    assert.equal(live.added.length, 2, 'it is added');
    assert.equal(live.added[1].length, 500, 'cut to the to-do text limit');
    // The field is gone when the transcript arrives (section folded away):
    // the take is kept by adding it.
    const folded = sandboxTodoSection({ items, recorder: 'live', fieldOnPage: false });
    assert.doesNotThrow(() => folded.render());
    folded.onTranscript()!('call bank');
    assert.deepEqual(folded.added, ['call bank'], 'with no field on the page the take is added, not lost');
    // No recorder on this device: the plain row, no mic, no status.
    const plain = sandboxTodoSection({ items, recorder: 'none', fieldOnPage: true });
    const plainNodes = stubWalk(plain.render());
    const plainField = plainNodes.find((n) => n.attrs.class === 'todo-field');
    assert.ok(plainField, 'the field wrapper is there without has-rec');
    assert.deepEqual(plainField!.children.map((c) => (c as StubNode).attrs.class), ['field todo-input'],
      'no mic and no status without a recorder');
    assert.ok(!plainNodes.some((n) => String(n.attrs.class || '').includes('has-rec')),
      'no has-rec wrapper without a recorder');
    // Typed and dictated text is the card's own state: a card rebuilt while
    // the text sits in the field (the list changed) carries it, and adding
    // clears it.
    const draft = sandboxTodoSection({ items, recorder: 'live', fieldOnPage: true });
    const fresh = draft.render();
    assert.equal(stubOfClass(fresh, 'field todo-input').value, '', 'a new card opens with an empty field');
    assert.equal(stubOfClass(fresh, 'todo-submit').disabled, true, 'and + off');
    const typedInto = stubOfClass(fresh, 'field todo-input');
    typedInto.value = 'Renew the parking pass ';
    typedInto.listeners.input();
    const whileTyping = draft.render();
    assert.equal(stubOfClass(whileTyping, 'field todo-input').value, 'Renew the parking pass ',
      'a card rebuilt while text is typed carries the typed text');
    assert.equal(stubOfClass(whileTyping, 'todo-submit').disabled, false, 'and + follows it');
    // The field on the page holds that text; a dictated take joins it.
    draft.liveInput.value = 'Renew the parking pass ';
    draft.onTranscript()!('today');
    const afterDictating = draft.render();
    assert.equal(stubOfClass(afterDictating, 'field todo-input').value, 'Renew the parking pass today',
      'a card rebuilt after dictating carries the dictated text');
    stubOfClass(afterDictating, 'field todo-input').listeners.keydown({ key: 'Enter' });
    assert.deepEqual(draft.added, ['Renew the parking pass today'], 'Enter adds the text in the field');
    const afterAdd = draft.render();
    assert.equal(stubOfClass(afterAdd, 'field todo-input').value, '', 'the next card opens empty');
    assert.equal(stubOfClass(afterAdd, 'todo-submit').disabled, true, 'with + off');
    // The stylesheet keeps typed text clear of the mic and sits the mic
    // inside the field, on tokens only.
    const wrapper = ruleBlock(CSS_SRC, '.todo-field');
    for (const need of ['position: relative', 'flex: 1', 'min-width: 0']) {
      assert.ok(wrapper.includes(need), `.todo-field must contain "${need}"`);
    }
    const room = ruleBlock(CSS_SRC, '.todo-field.has-rec .field');
    assert.ok(room.includes('padding-right: 46px'), 'the field reserves room for the mic on its right');
    const mic = ruleBlock(CSS_SRC, '.todo-field .mic-btn');
    assert.ok(mic.includes('position: absolute'), 'the mic sits inside the field wrapper, not in the text flow');
    assert.ok(mic.includes('right: 6px') && mic.includes('top: 50%'),
      'the mic is placed against the right edge, vertically centred');
    for (const block of [wrapper, room, mic, ruleBlock(CSS_SRC, '.todo-field .mic-btn.mic-btn-rec')]) {
      assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'no hex color literals in the todo-field rules');
      assert.ok(!block.includes('rgb('), 'no rgb() literals in the todo-field rules');
    }
  });

  it('T18: a refresh that changes nothing leaves the to-do card alone; a real change rebuilds it with its text kept', () => {
    const items = [
      { id: 'td-1', text: 'Book the annual check-up', done: false },
      { id: 'td-2', text: 'Pay the maintenance bill', done: false },
    ];
    const sb = sandboxTodoRefresh(items);
    const card = () => sb.page.sections;
    // The list view builds the card itself and puts it on the page.
    sb.renderTodoSection();
    card().push({ replaceWith: (node) => sb.replaced.push(node) });
    // Refresh after refresh with nothing changed (every inbox event asks the
    // app to refresh): the card is not touched, so the text being typed, the
    // keyboard focus and a recording in flight all stay.
    for (let i = 0; i < 3; i++) sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, 0, 'a refresh that brings no change must not replace the card');
    // Another screen added a to-do: the list really changed.
    items.push({ id: 'td-3', text: 'Added on another phone', done: false });
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, 1, 'a changed list rebuilds the card');
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, 1, 'and the next unchanged refresh leaves it alone again');
    // A tick, the fold and the collapse preference are real changes too.
    items[0] = { ...items[0], done: true };
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, 2, 'a ticked item rebuilds the card');
    assert.ok(stubWalk(sb.last()).some((n) => String(n.attrs.class || '').includes('todo-done')),
      'and the rebuilt card shows it done');
    sb.showAll(true);
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, 3, 'show-all rebuilds the card');
    sb.view.collapsed = true;
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, 4, 'collapsing rebuilds the card');
    assert.ok(!stubWalk(sb.last()).some((n) => n.attrs.class === 'todo-add'), 'a collapsed card has no add row');
    sb.view.collapsed = false;
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, 5, 're-opening rebuilds the card');
    // Away from the list (inside a conversation) there is no card to replace.
    card().length = 0;
    items.push({ id: 'td-4', text: 'Came in while away', done: false });
    assert.doesNotThrow(() => sb.renderTodoStripIntoDom());
    assert.equal(sb.replaced.length, 5, 'nothing is replaced while the card is off-screen');
    // Back on the list, the view builds the card from the current state.
    sb.renderTodoSection();
    card().push({ replaceWith: (node) => sb.replaced.push(node) });
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, 5, 'so the next refresh still has nothing to do');
    // A real rebuild while text sits in the field keeps the text.
    const typed = stubOfClass(sb.renderTodoSection(), 'field todo-input');
    typed.value = 'Finish the quarterly report';
    typed.listeners.input();
    items.push({ id: 'td-5', text: 'One more from elsewhere', done: false });
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, 6, 'the list changed, so the card is rebuilt');
    assert.equal(stubOfClass(sb.last(), 'field todo-input').value, 'Finish the quarterly report',
      'and the rebuilt card carries what was being typed');
    // The add row's record button exists only while the main recorder is
    // free, so that too is part of what the card is built from.
    const beforeCapture = sb.replaced.length;
    sb.capture({ id: 'live' });
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, beforeCapture + 1, 'the main recorder starting rebuilds the card');
    sb.capture(null);
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, beforeCapture + 2, 'and so does the main recorder ending');
    sb.renderTodoStripIntoDom();
    assert.equal(sb.replaced.length, beforeCapture + 2, 'after which the card is left alone again');
  });
  it('T19: signing out drops the unsent to-do text of the account that typed it', () => {
    const store: Record<string, string> = { 'vi.session_token': 'token-of-a', 'vi.tenant_id': 't-a' };
    const localStorage = {
      removeItem: (k: string) => { delete store[k]; },
      getItem: (k: string) => store[k] ?? null,
    };
    let shown = '';
    const sb = new Function(
      'LS_TOKEN', 'LS_TENANT', 'localStorage', 'systemFeeds', 'systemFeedSeq', 'systemFeedBusy', 'state', 'todoState',
      'todoMigrationPromise', 'todoDraft', 'todoRenderedSig', 'showLogin',
      `${sliceShortFn(JS_SRC, 'clearSession')}\n${sliceFn(JS_SRC, 'doSignOut')}\n`
        + 'return { signOut: doSignOut, setDraft(v) { todoDraft = v; }, draft: () => todoDraft, sig: () => todoRenderedSig };',
    )('vi.session_token', 'vi.tenant_id', localStorage, { status: {}, attention: null, activity: null }, { a: 1 }, { a: false }, {},
      { loaded: true, items: [{ id: 'x' }] }, null, '', 'built-from-account-a-list',
      (msg: string) => { shown = msg; }) as {
        signOut(): void; setDraft(v: string): void; draft(): string; sig(): string | null;
      };
    sb.setDraft('Present for the team, account A');
    sb.signOut();
    assert.equal(sb.draft(), '', "the next account never sees the last account's unsent to-do");
    assert.equal(sb.sig(), null, 'and no card is treated as already built for the new account');
    assert.equal('vi.session_token' in store, false, 'the session itself is gone');
    assert.equal(shown, 'Signed out.', 'sign-out itself still ends on the sign-in screen');
  });

  it('T20: the shared recorder paints the record control that is on the page, not the one it was built with', () => {
    const fn = sliceFn(JS_SRC, 'stepRecorderControls');
    assert.ok(JS_SRC.includes('const stepRecSurface = new Map();'), 'the recorder keeps one surface per key');
    assert.ok(fn.includes('const surface = stepRecSurface.get(key) ||'), "a control built for a key reuses that key's surface");
    assert.match(fn, / {2}surface\.btn = btn;\r?\n {2}surface\.status = status;\r?\n {2}if \(stepRecActive\.has\(key\)\) paint\(\);/,
      'the newest control pair becomes the surface before the first paint');
    // Nothing may write to the control the closure was built with: every
    // repaint and every status line goes through the surface.
    const ownWrites = fn.match(/recordButtonPaint\(btn,|(?<![.\w])status\.(textContent|title|disabled)\s*=/g) ?? [];
    assert.deepEqual(ownWrites, [], 'every repaint and status line must go through surface');
    // A take that could not be turned into text must still say so after the
    // stop repaints the control: the message lives on the surface.
    assert.ok(fn.includes("surface.notice = 'Could not turn that into text — type it instead.';"),
      'a failed transcription leaves its message on the surface');
    assert.ok(fn.includes("surface.status.textContent = surface.notice || '';"), 'the stop repaint puts that message back');
    assert.ok(fn.includes('surface.notice = null;'), 'and a new take clears it');
  });

  it('T21: an ended session drops the unsent to-do text (expiry and account switch, not only sign-out)', () => {
    let removed = 0;
    const sb = new Function(
      'LS_TOKEN', 'LS_TENANT', 'localStorage', 'todoDraft', 'todoRenderedSig',
      `${sliceShortFn(JS_SRC, 'clearSession')}\nreturn { clear: clearSession, now: () => ({ draft: todoDraft, sig: todoRenderedSig }) };`,
    )('vi.session_token', 'vi.tenant_id', { removeItem: () => { removed += 1; } }, 'Typed under one account', 'built-from-that-list') as {
      clear(): void; now(): { draft: string; sig: string | null };
    };
    assert.deepEqual(sb.now(), { draft: 'Typed under one account', sig: 'built-from-that-list' }, 'text and card memory start out set');
    sb.clear();
    assert.equal(removed, 2, 'the session tokens are removed as before');
    assert.deepEqual(sb.now(), { draft: '', sig: null }, 'and the unsent text and the card memory go with them');
  });
  it('T22: a to-do added where the fold would hide it unfolds the list, and its row is brought into view', async () => {
    const open = (n: number): TodoItem[] => Array.from({ length: n }, (_, i) => ({ id: `td-${i + 1}`, text: `Open to-do ${i + 1}`, done: false }));
    const saved: string[] = [];
    const save = async (text: string) => { saved.push(text); return { ok: true, todo: { id: 'td-server', text, done: false } }; };
    // Six open to-dos: five show, the sixth waits behind "Show all 6".
    const long = sandboxTodoAdd(open(6), save);
    long.mount(long.renderTodoSection() as StubNode);
    assert.equal(cardRows(long.card()).length, 5, 'a long list shows five rows');
    assert.equal(cardFoldLabel(long.card()), 'Show all 6', 'and names the rest behind the fold');
    assert.equal(long.addTodo('Call the bank'), true);
    assert.equal(long.now().showAll, true, 'a to-do that would land behind the fold unfolds the list');
    assert.equal(cardRows(long.card()).length, 7, 'so the card on the page shows all seven');
    assert.equal(cardFoldLabel(long.card()), 'Show less', 'and the fold row offers to fold again');
    const newRow = cardRows(long.card())[6];
    assert.equal(rowText(newRow), 'Call the bank', 'the new to-do is the last open row');
    assert.match(String(newRow.attrs['data-todo-id']), /^temp-/, 'there before the server answers');
    assert.equal(long.scrolled.length, 1, 'the new row is scrolled into view, once');
    assert.equal(long.scrolled[0], `.todo-section .todo-item[data-todo-id="${newRow.attrs['data-todo-id']}"]`, 'and it is that row');
    await settle();
    assert.deepEqual(saved, ['Call the bank'], 'the to-do is saved once');
    assert.doesNotMatch(String(cardRows(long.card())[6].attrs['data-todo-id']), /^temp-/, 'and the row now carries the server id');
    assert.equal(long.now().showAll, true, 'the list stays unfolded');
    // A to-do that shows anyway leaves the fold alone.
    const short = sandboxTodoAdd(open(3), save);
    short.mount(short.renderTodoSection() as StubNode);
    short.addTodo('Buy stamps');
    assert.equal(short.now().showAll, false, 'four to-dos do not unfold anything');
    assert.equal(cardFoldLabel(short.card()), null, 'and still have no fold row');
    assert.equal(short.scrolled.length, 1, 'but the new row is still brought into view');
    // Done to-dos sit below the open ones: with four open, the new one is the fifth open row and shows.
    const mixed = sandboxTodoAdd([...open(4), { id: 'td-d1', text: 'Done yesterday', done: true }, { id: 'td-d2', text: 'Done on Monday', done: true }], save);
    mixed.mount(mixed.renderTodoSection() as StubNode);
    assert.equal(cardFoldLabel(mixed.card()), 'Show all 6', 'six to-dos fold');
    mixed.addTodo('Pick up the parcel');
    assert.equal(mixed.now().showAll, false, 'the fifth open row shows without unfolding');
    assert.equal(rowText(cardRows(mixed.card())[4]), 'Pick up the parcel');
    // With five open, the new one would be the sixth row: the list unfolds.
    const edge = sandboxTodoAdd([...open(5), { id: 'td-d1', text: 'Done yesterday', done: true }], save);
    edge.mount(edge.renderTodoSection() as StubNode);
    edge.addTodo('Water the plants');
    assert.equal(edge.now().showAll, true, 'a sixth open row unfolds the list');
    assert.equal(rowText(cardRows(edge.card())[5]), 'Water the plants');
    // A to-do that is not an add changes nothing.
    const none = sandboxTodoAdd(open(6), save);
    none.mount(none.renderTodoSection() as StubNode);
    assert.equal(none.addTodo('   '), false, 'blank is not a to-do');
    assert.equal(none.addTodo('x'.repeat(501)), false, 'nor one over the text limit');
    assert.equal(none.now().showAll, false, 'so nothing unfolds');
    assert.equal(none.replaced.length, 0, 'and the card is left alone');
    await settle();
    assert.equal(saved.length, 4, 'nothing was saved for a refused to-do');
  });

  it('T23: a to-do that cannot be saved returns its words to the box — never across an ended session', async () => {
    const one: TodoItem[] = [{ id: 'td-1', text: 'Book the annual check-up', done: false }];
    const offline = () => Promise.reject(Object.assign(new Error('Could not reach the server.'), { status: 0 }));
    // Typed: the box was emptied when + was tapped.
    const typed = sandboxTodoAdd(one, offline);
    typed.mount(typed.renderTodoSection() as StubNode);
    typed.addTodo('Finish the quarterly report');
    assert.equal(typed.box().value, '', 'the box is empty while the to-do is being saved');
    assert.equal(cardRows(typed.card()).length, 2, 'and the to-do shows at once');
    await settle();
    assert.equal(typed.now().items.length, 1, 'the list is as it was');
    assert.equal(cardRows(typed.card()).length, 1, 'and so is the card');
    assert.equal(typed.box().value, 'Finish the quarterly report', 'the words are back in the box');
    assert.equal(typed.plus().disabled, false, 'with + on, so one tap retries');
    assert.deepEqual(typed.notices, ['Could not save to-do — check your connection and try again.'], 'and the app says why');
    // The server refusing behaves the same.
    const refused = sandboxTodoAdd(one, () => Promise.reject(Object.assign(new Error('Something went wrong on the server.'), { status: 500 })));
    refused.mount(refused.renderTodoSection() as StubNode);
    refused.addTodo('Pay the maintenance bill');
    await settle();
    assert.equal(refused.box().value, 'Pay the maintenance bill', 'a refused save returns the words too');
    assert.equal(refused.now().items.length, 1);
    // The sign-in ended while the save was in flight: nothing comes back, the
    // text belongs to the account that typed it.
    const expired = sandboxTodoAdd(one, async (_text, session) => { session.token = null; throw Object.assign(new Error('unauthorized'), { status: 401 }); });
    expired.mount(expired.renderTodoSection() as StubNode);
    expired.addTodo('Present for the team, account A');
    await settle();
    assert.equal(expired.now().draft, '', 'an ended session takes its unsent text with it');
    assert.equal(expired.box().value, '', "so the next account's box starts empty");
    assert.equal(expired.now().items.length, 1, 'the list is still put back');
    assert.equal(expired.notices.length, 1, 'and the app still says why');
    // Words typed meanwhile are left alone.
    const busy = sandboxTodoAdd(one, offline);
    busy.mount(busy.renderTodoSection() as StubNode);
    busy.addTodo('First one');
    busy.setDraft('Second one, already being typed');
    await settle();
    assert.equal(busy.now().draft, 'Second one, already being typed', 'what is being typed now is not overwritten');
    // A save that works leaves the box as it is.
    const fine = sandboxTodoAdd(one, async (text) => ({ ok: true, todo: { id: 'td-9', text, done: false } }));
    fine.mount(fine.renderTodoSection() as StubNode);
    fine.addTodo('All good');
    await settle();
    assert.equal(fine.now().draft, '', 'nothing returns to the box when the save worked');
    assert.equal(fine.box().value, '');
    assert.equal(fine.notices.length, 0, 'and nothing is reported');
  });

  it('T24: a second tap on a record button while the microphone is still opening starts no second recorder', async () => {
    const w = sandboxRecorder();
    const ctl = w.build('todo-add');
    const click = () => (ctl.btn.attrs.onclick as () => Promise<void>)();
    // Taps are counted the moment they are made, never awaited: on an app
    // without the guard a second tap hangs on its own microphone request.
    const opening = click(); // the first tap: the microphone is opening
    void click();            // a second tap lands before it opened
    // The card can be rebuilt between two taps: its new button obeys the same guard.
    const rebuilt = w.build('todo-add');
    void (rebuilt.btn.attrs.onclick as () => Promise<void>)();
    assert.equal(w.gum.calls, 1, 'the microphone is asked once, by whichever button was tapped');
    w.openGum();
    await opening;
    assert.equal(w.gum.recorders, 1, 'so one recorder runs');
    assert.equal(w.active.has('todo-add'), true, 'and it is the live take');
    assert.match(String(rebuilt.btn.attrs.class), /mic-btn-rec/, 'the button on the page shows it');
    await click(); // stop
    assert.equal(w.active.has('todo-add'), false, 'the take ends');
    assert.equal(w.gum.recorders, 1, 'with no second recorder behind it');
    // A refused microphone releases the button: the next tap asks again.
    w.failNextGum();
    await click();
    assert.equal(rebuilt.status.textContent, 'Microphone unavailable.', 'the refusal is still reported');
    const again = click();
    assert.equal(w.gum.calls, 3, 'and a later tap asks the microphone again');
    w.openGum();
    await again;
    assert.equal(w.gum.recorders, 2, 'and records');
    assert.equal(w.active.has('todo-add'), true);
    await click();
    assert.equal(w.active.has('todo-add'), false, 'and stops as before');
  });

  it('T25: a refresh that lands while a to-do is being saved does not hide the words when the save then fails', async () => {
    const one: TodoItem[] = [{ id: 'td-1', text: 'Book the annual check-up', done: false }];
    let failSave: ((reason: unknown) => void) | null = null;
    const waiting = () => new Promise((_resolve, reject) => { failSave = reject; });
    const slow = sandboxTodoAdd(one, waiting);
    slow.mount(slow.renderTodoSection() as StubNode);
    slow.addTodo('Renew the passport');
    assert.equal(slow.replaced.length, 1, 'the add built the card with the new row');
    // Every inbox event asks the app to refresh the list. The server does not
    // have the new to-do yet, so the card is built again without its row.
    slow.refresh(one.slice());
    assert.equal(slow.replaced.length, 2, 'the refresh rebuilt the card');
    assert.equal(cardRows(slow.card()).length, 1, 'without the row that is still being saved');
    assert.equal(slow.box().value, '', 'and the box is still empty');
    failSave!(Object.assign(new Error('Could not reach the server.'), { status: 0 }));
    await settle();
    assert.equal(slow.replaced.length, 3, 'the failure builds the card again although the list is the same');
    assert.equal(slow.box().value, 'Renew the passport', 'so the words are back in the box');
    assert.equal(slow.plus().disabled, false, 'with + on, so one tap retries');
    assert.equal(slow.notices.length, 1, 'and the app says why');
  });

  it('T26: when saves overlap, a to-do that could not be saved takes only its own row off the list', async () => {
    const base: TodoItem[] = [{ id: 'td-1', text: 'Book the annual check-up', done: false }];
    type Pending = { resolve(value: unknown): void; reject(reason: unknown): void };
    const pending = new Map<string, Pending>();
    const hold = (text: string) => new Promise((resolve, reject) => { pending.set(text, { resolve, reject }); });
    // The first save fails while the second is still on its way.
    const two = sandboxTodoAdd(base, hold);
    two.mount(two.renderTodoSection() as StubNode);
    two.addTodo('First one');
    two.addTodo('Second one');
    assert.equal(cardRows(two.card()).length, 3, 'both to-dos show at once');
    pending.get('First one')!.reject(Object.assign(new Error('Could not reach the server.'), { status: 0 }));
    await settle();
    assert.deepEqual(cardRows(two.card()).map(rowText), ['Book the annual check-up', 'Second one'], 'only the failed to-do leaves the list');
    assert.equal(two.box().value, 'First one', 'its words are back in the box');
    pending.get('Second one')!.resolve({ ok: true, todo: { id: 'td-2', text: 'Second one', done: false } });
    await settle();
    assert.equal(cardRows(two.card())[1].attrs['data-todo-id'], 'td-2', 'the other to-do is saved and shows under its own id');
    // Both fail: both rows leave the list, and no row stays for a to-do that was never saved.
    const both = sandboxTodoAdd(base, hold);
    both.mount(both.renderTodoSection() as StubNode);
    both.addTodo('Third one');
    both.addTodo('Fourth one');
    pending.get('Third one')!.reject(new Error('offline'));
    await settle();
    pending.get('Fourth one')!.reject(new Error('offline'));
    await settle();
    assert.deepEqual(cardRows(both.card()).map(rowText), ['Book the annual check-up'], 'no row stays behind for a to-do that was not saved');
    assert.equal(both.box().value, 'Third one', 'the words of the to-do whose failure landed first are in the box');
    assert.equal(both.notices.length, 2, 'and each failure is reported');
    // A change another screen made while the save was on its way is kept.
    let drop: ((reason: unknown) => void) | null = null;
    const slow = sandboxTodoAdd(base, () => new Promise((_resolve, reject) => { drop = reject; }));
    slow.mount(slow.renderTodoSection() as StubNode);
    slow.addTodo('Fifth one');
    slow.refresh([{ ...base[0], done: true }]);
    drop!(new Error('offline'));
    await settle();
    assert.equal(cardRows(slow.card()).length, 1, 'only the unsaved to-do leaves');
    assert.ok(String(cardRows(slow.card())[0].attrs.class).split(' ').includes('todo-done'), 'the to-do ticked elsewhere is still ticked');
  });

  it('T27: a take that cannot start releases the microphone it opened; a take that records keeps it until it stops', async () => {
    const w = sandboxRecorder();
    const ctl = w.build('todo-add');
    const click = () => (ctl.btn.attrs.onclick as () => Promise<void>)();
    // No recorder can be built for the stream the microphone gave.
    w.fails.construct = true;
    const noRecorder = click();
    w.openGum();
    await noRecorder;
    assert.equal(w.opened.length, 1, 'the microphone was opened');
    assert.equal(w.opened[0].track.stops, 1, 'and released again when no recorder could be built');
    assert.equal(w.active.has('todo-add'), false, 'no take is live');
    assert.equal(ctl.status.textContent, 'Microphone unavailable.', 'and the app says so');
    // The recorder is built but will not start.
    w.fails.start = true;
    const noStart = click();
    w.openGum();
    await noStart;
    assert.equal(w.opened.length, 2, 'the microphone was asked again: the button was released');
    assert.equal(w.opened[1].track.stops, 1, 'and released when the take could not start');
    assert.equal(w.active.has('todo-add'), false, 'still no take is live');
    // A take that records keeps its microphone until it is stopped.
    const live = click();
    w.openGum();
    await live;
    assert.equal(w.opened.length, 3, 'the microphone was opened for the take');
    assert.equal(w.opened[2].track.stops, 0, 'a recording take keeps its microphone');
    assert.equal(w.active.has('todo-add'), true, 'and is live');
    await click();
    assert.equal(w.opened[2].track.stops, 1, 'its stop releases the microphone, once');
    assert.equal(w.active.has('todo-add'), false, 'and the take is over');
    // A refused microphone opens nothing and still says so.
    w.failNextGum();
    await click();
    assert.equal(w.opened.length, 3, 'nothing was opened');
    assert.equal(ctl.status.textContent, 'Microphone unavailable.');
  });
});
