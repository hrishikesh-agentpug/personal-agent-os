/**
 * Live-pane vm smoke (AI-246 v2/v3, WP-H): public/app.js is a classic script —
 * every top-level function is a global — so the whole file evaluates inside
 * `new Function` against a minimal DOM mock, the same harness pattern as
 * answer-shapes.test.ts (which shadows the DOM globals to undefined). The
 * file's only top-level side effects are the two fullscreenchange listener
 * registrations and the trailing boot() call: the document mock captures the
 * first, and the loader strips the second — the smoke drives the live pane
 * by hand instead of booting the app.
 *
 * The invariant under test (SPEC gate 4): NO input POST leaves the client
 * while the pane is not fullscreen. Two independent checks enforce it — the
 * strictly-remote listeners (pane keydown, type-field input) attach only on
 * fullscreen entry and detach on exit, and postInput() (the single funnel
 * every command exits through) refuses to send while liveInput.on is false.
 * v3 splits the surface: the img's gesture listeners attach at pane MOUNT
 * and serve LOCAL view zoom/pan in both modes — this suite exercises both
 * halves plus the gesture→command mapping and the displayed→page coordinate
 * math through the view transform.
 */

import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const TASK = 'vi-livepane01';

// --- minimal DOM mock ----------------------------------------------------------
//
// Just enough surface for the live-pane code to run: listener capture on
// document (fullscreenchange) and on elements (the gesture listeners),
// classList, fullscreen enter/exit that fire fullscreenchange like a real
// browser, getBoundingClientRect + naturalWidth/Height for the coordinate
// math, and focus/blur on the type field.

interface MockElement {
  tagName: string;
  nodeType: number; // 1 — h() nests element children only for nodeType-truthy nodes
  listeners: Record<string, Array<{ fn: (e: any) => void; opts: unknown }>>;
  classes: Set<string>;
  classList: {
    add: (c: string) => void;
    remove: (c: string) => void;
    contains: (c: string) => boolean;
  };
  attrs: Record<string, string>;
  children: unknown[];
  value: string;
  focused: boolean;
  rect: { left: number; top: number; width: number; height: number };
  naturalWidth: number;
  naturalHeight: number;
  isConnected: boolean;
  className: string;
  style: Record<string, string>;
  // v3 view math reads transform-immune layout values, not the client rect
  offsetLeft: number;
  offsetTop: number;
  offsetWidth: number;
  offsetHeight: number;
  clientWidth: number;
  clientHeight: number;
  firstChild: unknown;
  // Element-removal surface (wp-fix-lp defect 5): the drag-arm marker is
  // removed through DOM removal — the mock tracks the parent link append()
  // sets and flags remove() calls, so a test can name the specific mark.
  parent: MockElement | null;
  removed: boolean;
  remove: () => void;
  addEventListener: (type: string, fn: (e: any) => void, opts?: unknown) => void;
  removeEventListener: (type: string, fn: (e: any) => void) => void;
  dispatch: (type: string, ev: unknown) => void;
  setAttribute: (k: string, v: string) => void;
  append: (...kids: unknown[]) => void;
  replaceChildren: (...kids: unknown[]) => void;
  focus: () => void;
  blur: () => void;
  getBoundingClientRect: () => MockElement['rect'];
  closest: () => null;
  querySelector: (sel: string) => MockElement | null;
  requestFullscreen?: () => Promise<void>;
  webkitRequestFullscreen?: () => Promise<void>;
  listenerCount: () => number;
}

function makeElement(tag: string, doc: MockDocument, fullscreenCapable: boolean): MockElement {
  const el = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    listeners: {} as MockElement['listeners'],
    classes: new Set<string>(),
    attrs: {} as Record<string, string>,
    children: [] as unknown[],
    value: '',
    focused: false,
    rect: { left: 0, top: 0, width: 400, height: 200 },
    naturalWidth: 800,
    naturalHeight: 400,
    isConnected: true,
    className: '',
    style: {} as Record<string, string>,
    // The default element box: 400×200 at (0,0) — matches the pre-v3 rect
    // fixture so the coordinate math keeps its clean 2× scale on an 800×400
    // page.
    offsetLeft: 0,
    offsetTop: 0,
    offsetWidth: 400,
    offsetHeight: 200,
    clientWidth: 400,
    clientHeight: 200,
    parent: null,
    removed: false,
  } as MockElement;
  el.remove = () => {
    el.removed = true;
    if (el.parent) {
      const i = el.parent.children.indexOf(el);
      if (i >= 0) el.parent.children.splice(i, 1);
      el.parent = null;
    }
  };
  Object.defineProperty(el, 'firstChild', {
    get: () => el.children[0] ?? null,
    configurable: true,
  });
  el.classList = {
    add: (c) => el.classes.add(c),
    remove: (c) => el.classes.delete(c),
    contains: (c) => el.classes.has(c),
  };
  el.addEventListener = (type, fn, opts) => {
    (el.listeners[type] ||= []).push({ fn, opts });
  };
  el.removeEventListener = (type, fn) => {
    el.listeners[type] = (el.listeners[type] || []).filter((l) => l.fn !== fn);
  };
  el.dispatch = (type, ev) => {
    for (const l of [...(el.listeners[type] || [])]) l.fn(ev);
  };
  el.setAttribute = (k, v) => {
    el.attrs[k] = String(v);
  };
  el.append = (...kids) => {
    for (const k of kids) {
      const c = k as MockElement;
      if (c && typeof c === 'object' && 'children' in c) c.parent = el;
      el.children.push(k);
    }
  };
  el.replaceChildren = (...kids) => {
    el.children = kids;
  };
  el.focus = () => {
    el.focused = true;
  };
  el.blur = () => {
    el.focused = false;
  };
  el.getBoundingClientRect = () => el.rect;
  el.closest = () => null;
  // Real enough for the live pane's remount path: a recursive className
  // search over children (h() assigns className, not a class attribute).
  el.querySelector = (sel: string) => {
    const want = sel.replace(/^\./, '');
    const walk = (kids: unknown[]): MockElement | null => {
      for (const k of kids) {
        const c = k as MockElement;
        if (!c || typeof c !== 'object' || !Array.isArray(c.children)) continue;
        if (String(c.className || '').split(/\s+/).includes(want)) return c;
        const found = walk(c.children);
        if (found) return found;
      }
      return null;
    };
    return walk(el.children);
  };
  el.listenerCount = () =>
    Object.values(el.listeners).reduce((n, arr) => n + arr.length, 0);
  if (fullscreenCapable) {
    // Mirrors the real browser: the promise resolves, fullscreenElement is
    // set, and a fullscreenchange event fires — entering is a request, not a
    // flag, and app.js arms capture from the event.
    el.requestFullscreen = () => {
      doc.fullscreenElement = el;
      doc.fire('fullscreenchange');
      return Promise.resolve();
    };
  }
  return el;
}

interface MockDocument {
  fullscreenElement: MockElement | null;
  hidden: boolean;
  listeners: Record<string, Array<(e?: any) => void>>;
  byId: Map<string, MockElement>;
  addEventListener: (type: string, fn: (e?: any) => void) => void;
  removeEventListener: (type: string, fn: (e?: any) => void) => void;
  fire: (type: string) => void;
  exitFullscreen: () => Promise<void>;
  getElementById: (id: string) => MockElement | null;
  createElement: (tag: string) => MockElement;
  createElementNS: (ns: string, tag: string) => MockElement;
  createTextNode: (t: string) => { nodeType: number; textContent: string };
  documentElement: MockElement;
}

function makeDocument(): MockDocument {
  const doc = {
    fullscreenElement: null,
    hidden: false,
    listeners: {} as MockDocument['listeners'],
    byId: new Map<string, MockElement>(),
    documentElement: null,
  } as unknown as MockDocument;
  doc.addEventListener = (type, fn) => {
    (doc.listeners[type] ||= []).push(fn);
  };
  doc.removeEventListener = (type, fn) => {
    doc.listeners[type] = (doc.listeners[type] || []).filter((f) => f !== fn);
  };
  doc.fire = (type) => {
    for (const fn of [...(doc.listeners[type] || [])]) fn();
  };
  doc.exitFullscreen = () => {
    doc.fullscreenElement = null;
    doc.fire('fullscreenchange');
    return Promise.resolve();
  };
  // The v3 arm() drives the real mountLivePane, which needs the live-slot
  // element the conversation render would have made — tests register one.
  doc.getElementById = (id) => doc.byId.get(id) ?? null;
  doc.createElement = (tag) => makeElement(tag, doc, false);
  // h() builds the pane's buttons with inline SVG icons (expandIcon,
  // crossIcon) — svgEl goes through createElementNS.
  doc.createElementNS = (_ns, tag) => makeElement(tag, doc, false);
  doc.createTextNode = (t) => ({ nodeType: 3, textContent: t });
  doc.documentElement = makeElement('html', doc, false);
  return doc;
}

// --- the harness ----------------------------------------------------------------

interface Harness {
  app: any;
  doc: MockDocument;
  win: { fire: (type: string) => void };
  calls: Array<{ url: string; opts: { method?: string; headers?: Record<string, string>; body?: string } }>;
  bodies: () => Array<Record<string, unknown>>;
  arm: (opts?: { fullscreenApi?: boolean; dims?: { w: number; h: number } | null }) => {
    img: MockElement;
    pane: MockElement;
    viewport: MockElement;
    typeInput: MockElement;
    urlInput: MockElement;
  };
}

function loadApp(): Harness {
  const paneSrc = readFileSync(join(PKG_ROOT, 'public', 'live-pane.js'), 'utf8');
  // APP_JS (inline-links.test.ts convention) points the loader at a different
  // app.js — used when a concurrent session has the real file mid-rewrite.
  const appJsEnv = process.env.APP_JS;
  const appJsPath = appJsEnv ? resolve(PKG_ROOT, appJsEnv) : join(PKG_ROOT, 'public', 'app.js');
  const appSrc = readFileSync(appJsPath, 'utf8');
  // Strip the boot() call — the one top-level entry point the smoke does not
  // want (it would run the login view against the mock). Everything else at
  // top level is declarations plus the fullscreenchange registrations, which
  // the document mock captures for the native-path tests.
  const stripped = appSrc.replace(/\nboot\(\);\s*$/, '\n');
  assert.notEqual(stripped.length, appSrc.length, 'the trailing boot() call was not found to strip');
  // Browser order: live-pane.js evals before app.js (the pane's globals must
  // exist when app.js's own top-level code could reach stopLiveWatch()).
  const src = paneSrc + '\n;\n' + stripped;

  const factory = new Function(
    'document',
    'window',
    'localStorage',
    'navigator',
    'history',
    'location',
    'fetch',
    'getComputedStyle',
    'WebSocket',
    'Image',
    'Notification',
    src +
      '\n; return { liveInput, liveWatch, liveView, state, postInput, toPagePoint,' +
      ' livePageDims, livePaintedRect, liveDeltaScale, enterLiveFullscreen, setLiveKeyboard,' +
      ' enterCssFullscreen, exitLiveFullscreen, onLiveFullscreenChange,' +
      ' setLiveInputActive, attachLiveInput, attachLiveView, detachLiveInput,' +
      ' teardownLiveInput, noteLiveDims,' +
      ' onLiveTouchStart, onLiveTouchMove, onLiveTouchEnd, onLiveTouchCancel,' +
      ' onLiveMouseDown, onLiveMouseMove, onLiveMouseUp, onLiveWheel,' +
      ' onLiveDblClick, onLiveTypeInput, onLiveKeyDown, sendLiveKey,' +
      ' sendLiveScroll, insertedDelta, mountLivePane, deactivateLive,' +
      ' syncLiveSpinner, onLiveImgLoad, LIVE_STALL_MS,' +
      ' LIVE_KEYS, LIVE_TAP_MAX_PX, LIVE_TAP_MAX_MS, LIVE_LONGPRESS_MS,' +
      ' LIVE_SCROLL_FLUSH_MS, LIVE_DRAG_ARM_MS, LIVE_DRAG_FLUSH_MS, LIVE_DRAG_MARK_MS,' +
      ' LIVE_INPUT_INFLIGHT_MAX, LIVE_DBLTAP_MS,' +
      ' LIVE_DBLTAP_ZOOM, openComposer, replySteerMode,' +
      // WP-4 (2026-09-22): let a test rebind the app.js function declarations
      // the pane's onclick closes over — assigning to an app property does NOT
      // reach the closure binding, so the setter must run inside the factory
      // scope itself.
      ' stubOpenComposer: (fn) => { openComposer = fn; },' +
      ' stubReplySteerMode: (fn) => { replySteerMode = fn; },' +
      // wp-fix-lp defect 2: the drag serializer must be observed while a POST
      // is still in flight — fetch must defer. Same rebinding caveat as
      // openComposer: assign inside the factory scope.
      ' stubFetch: (fn) => { fetch = fn; } };'
  );

  const doc = makeDocument();
  const calls: Harness['calls'] = [];
  const fetchMock = (url: string, opts: Harness['calls'][number]['opts']) => {
    calls.push({ url, opts });
    return Promise.resolve({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ ok: true, seq: calls.length }),
    });
  };
  const storage = new Map<string, string>([['vi.session_token', 'sess-tok']]);
  const localStorageMock = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
    removeItem: (k: string) => void storage.delete(k),
  };
  // The window mock captures listeners the same way the document mock does —
  // v3 arms a resize listener on it while the view is zoomed.
  const winListeners: Record<string, Array<() => void>> = {};
  const win = {
    addEventListener: (t: string, fn: () => void) => {
      (winListeners[t] ||= []).push(fn);
    },
    removeEventListener: (t: string, fn: () => void) => {
      winListeners[t] = (winListeners[t] || []).filter((f) => f !== fn);
    },
    fire: (t: string) => {
      for (const fn of [...(winListeners[t] || [])]) fn();
    },
  };
  const app = factory(
    doc,
    win,
    localStorageMock,
    {}, // navigator
    {}, // history
    {}, // location
    fetchMock,
    () => ({ getPropertyValue: () => '' }), // getComputedStyle
    class {}, // WebSocket — ws-push cutover: the app opens a WebSocket here now
    class {}, // Image
    class {} // Notification
  );

  return {
    app,
    doc,
    win,
    calls,
    bodies: () => calls.map((c) => JSON.parse(String(c.opts.body))),
    arm: (opts = {}) => {
      // v3 arms the pane for real: the slot element the conversation render
      // would have created is registered, and mountLivePane builds the pane —
      // viewport wrapper, img, toolbar, type field — attaching the view-gesture
      // listeners exactly as production does.
      const slot = makeElement('div', doc, false);
      doc.byId.set('live-slot-' + TASK, slot);
      app.liveWatch.active = TASK;
      app.liveWatch.dims.set(TASK, opts.dims === undefined ? { w: 800, h: 400 } : opts.dims);
      // livePageDims keys the status dims off liveInput.taskId (the task being
      // driven), which enterLiveFullscreen sets — the pure mapping tests skip
      // fullscreen, so arm() seeds it to mirror the driven state.
      app.liveInput.taskId = TASK;
      app.mountLivePane(TASK);
      const img = app.liveWatch.img as MockElement;
      const pane = app.liveInput.pane as MockElement;
      const viewport = app.liveWatch.viewport as MockElement;
      const typeInput = app.liveInput.typeInput as MockElement;
      const urlInput = app.liveInput.urlInput as MockElement;
      if (opts.fullscreenApi !== false) {
        // h()-built elements are not fullscreen-capable in the mock — give the
        // pane the same requestFullscreen a real one carries.
        pane.requestFullscreen = () => {
          doc.fullscreenElement = pane;
          doc.fire('fullscreenchange');
          return Promise.resolve();
        };
      }
      return { img, pane, viewport, typeInput, urlInput };
    },
  };
}

// --- event fixtures ---------------------------------------------------------------

const ev = (over: Record<string, unknown> = {}) => ({ preventDefault() {}, ...over });
const pt = (x: number, y: number) => ({ clientX: x, clientY: y });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A fetch that records calls into the harness's `calls` array but does not
 * resolve until told — the way a test holds input POSTs "in flight" to prove
 * cap behaviour (defect 1) and POST ordering (defect 2). api() reads
 * res.headers/res.json on resolution, so the released value carries both.
 */
function deferredFetch(app: Harness['app'], calls: Harness['calls']) {
  const resolvers: Array<() => void> = [];
  app.stubFetch((url: string, opts: Harness['calls'][number]['opts']) => {
    calls.push({ url, opts });
    return new Promise((res) => {
      resolvers.push(() =>
        res({
          status: 200,
          ok: true,
          headers: { get: () => null },
          json: () => Promise.resolve({ ok: true, seq: calls.length }),
        } as unknown as Response));
    });
  });
  return {
    releaseAt: (i: number) => resolvers[i] && resolvers[i](),
    releaseAll: () => resolvers.forEach((r) => r()),
    pending: () => resolvers.length,
  };
}

// --- the pane head's honesty + chat path (WP-4, 2026-09-22) ----------------------
//
// The pane says what it IS — remote control of the agent's page — and offers
// the chat path (message the agent) beside take-over, so an operator who wants
// to TALK to the worker is not funneled into page input.

describe('pane head — remote-control honesty + Message the agent', () => {
  const els = (kids: unknown[]): MockElement[] =>
    kids.filter((k): k is MockElement => typeof (k as MockElement)?.tagName === 'string');
  const textOf = (el: MockElement): string =>
    el.children
      .map((c) => (typeof (c as { textContent?: string }).textContent === 'string'
        ? (c as { textContent: string }).textContent
        : ''))
      .join('');

  it('the head reads "Remote control — this drives the page, not the agent"', () => {
    const { arm } = loadApp();
    const { pane } = arm();
    const head = els(pane.children)[0];
    const label = els(head.children).find((c) => c.className.includes('live-label'));
    assert.ok(label, 'the head must carry the .live-label span');
    assert.equal(textOf(label), 'Remote control — this drives the page, not the agent');
  });

  it('the type field placeholder says it types into the page, not a message to the agent', () => {
    const { arm } = loadApp();
    const { typeInput } = arm();
    assert.equal(typeInput.attrs['placeholder'], 'Type into the page — not a message to the agent');
  });

  it('"Message the agent" opens the text sheet continuing the live conversation', () => {
    const { app, arm } = loadApp();
    const { pane } = arm();
    const conv = { state: 'running', latest_task_id: 'vi-ct1234567890' };
    app.state.conversation = conv;
    const seen: unknown[] = [];
    app.stubOpenComposer((opts: unknown) => { seen.push(opts); });
    app.stubReplySteerMode(() => 'interrupt');
    const head = els(pane.children)[0];
    const msgBtn = els(head.children).find((c) => c.attrs['aria-label'] === 'Message the agent');
    assert.ok(msgBtn, 'a "Message the agent" button must sit in the pane head');
    msgBtn.dispatch('click', {});
    assert.equal(seen.length, 1, 'the click must open the text sheet exactly once');
    assert.deepEqual(seen[0], {
      continuesTaskId: 'vi-ct1234567890',
      steer: 'interrupt',
      conv,
    });
  });

  it('"Message the agent" is a no-op while no conversation is open', () => {
    const { app, arm } = loadApp();
    const { pane } = arm();
    app.state.conversation = null;
    const seen: unknown[] = [];
    app.stubOpenComposer((opts: unknown) => { seen.push(opts); });
    const head = els(pane.children)[0];
    const msgBtn = els(head.children).find((c) => c.attrs['aria-label'] === 'Message the agent');
    assert.ok(msgBtn);
    msgBtn.dispatch('click', {});
    assert.equal(seen.length, 0);
  });
});


describe('fullscreen gating — no input POST while not fullscreen', () => {
  it('liveInput.on starts false and every gesture path stays silent', () => {
    const { app, calls, arm } = loadApp();
    arm(); // pane + img wired, but fullscreen never entered
    assert.equal(app.liveInput.on, false);
    const touch = { ...ev(), touches: [pt(100, 50)], changedTouches: [pt(100, 50)] };
    app.onLiveTouchStart(touch);
    app.onLiveTouchMove({ ...ev(), touches: [pt(100, 20)] });
    app.onLiveTouchEnd({ ...ev(), touches: [], changedTouches: [pt(100, 50)] });
    app.onLiveMouseDown(ev({ clientX: 100, clientY: 50 }));
    app.onLiveMouseUp(ev({ clientX: 100, clientY: 50 }));
    app.onLiveWheel(ev({ clientX: 100, clientY: 50, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    app.onLiveDblClick(ev({ clientX: 100, clientY: 50 }));
    app.onLiveKeyDown(ev({ key: 'Enter', code: 'Enter', target: app.liveInput.typeInput }));
    app.onLiveTypeInput();
    app.sendLiveScroll(100, 50, 0, 40);
    app.postInput({ type: 'tap', x: 1, y: 1 }); // the funnel itself, bypassing gestures
    assert.equal(calls.length, 0, 'no input POST may leave the client outside fullscreen');
  });

  it('postInput also refuses when the driven task does not match the watched one', () => {
    const { app, calls, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    assert.equal(app.liveInput.on, true);
    app.liveInput.taskId = 'vi-other-task'; // gate half two: taskId must equal liveWatch.active
    app.postInput({ type: 'tap', x: 1, y: 1 });
    assert.equal(calls.length, 0);
    app.liveInput.taskId = TASK;
    app.postInput({ type: 'tap', x: 1, y: 1 });
    assert.equal(calls.length, 1);
    app.exitLiveFullscreen();
  });
});

// --- fullscreen entry/exit -----------------------------------------------------------

describe('expand → fullscreen → exit lifecycle', () => {
  it('native Fullscreen API path: view listeners attach at mount; enter arms remote capture, exit detaches only it', async () => {
    const { app, arm } = loadApp();
    const { img, pane, typeInput } = arm();
    // v3: the img's gesture surface attaches at MOUNT and works in watch-only
    // — view gestures are not input. Only the strictly-remote listeners wait
    // for fullscreen.
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'mousedown', 'mousemove', 'mouseup', 'wheel', 'dblclick']) {
      assert.ok((img.listeners[type] || []).length > 0, `img must listen for ${type} from mount`);
    }
    assert.equal(pane.listenerCount(), 0, 'no remote-input listeners before fullscreen');
    assert.equal(typeInput.listenerCount(), 0, 'no type-field listener before fullscreen');
    app.enterLiveFullscreen(TASK);
    assert.equal(app.liveInput.on, true, 'fullscreenchange armed the input gate');
    assert.equal(app.liveInput.fallback, false);
    assert.ok((pane.listeners['keydown'] || []).length > 0, 'pane must listen for keydown');
    assert.ok((typeInput.listeners['input'] || []).length > 0, 'type field must listen for input');
    assert.equal(typeInput.focused, false, 'entering must NOT focus the type field: the keyboard is opt-in');
    app.setLiveKeyboard(true);
    assert.equal(typeInput.focused, true, 'the Keyboard toggle focuses the type field');
    app.exitLiveFullscreen();
    assert.equal(app.liveInput.on, false);
    assert.equal(img.listenerCount(), 10, 'exit leaves the mount-attached view listeners (9 gesture + the spinner load listener) in place');
    assert.equal(pane.listenerCount(), 0, 'exit detached the pane keydown listener');
    assert.equal(typeInput.listenerCount(), 0, 'exit detached the type-field listener');
    assert.deepEqual(app.liveInput.detach, []);
    assert.equal(typeInput.value, '', 'the type field clears on exit');
  });

  it('CSS fallback path (API absent): live-fullscreen class toggles with the gate', () => {
    const { app, arm } = loadApp();
    const { pane } = arm({ fullscreenApi: false });
    app.enterLiveFullscreen(TASK);
    assert.equal(app.liveInput.on, true);
    assert.equal(app.liveInput.fallback, true);
    assert.ok(pane.classes.has('live-fullscreen'));
    app.exitLiveFullscreen();
    assert.equal(app.liveInput.on, false);
    assert.equal(app.liveInput.fallback, false);
    assert.ok(!pane.classes.has('live-fullscreen'));
  });

  it('a denied fullscreen request lands on the CSS fallback', async () => {
    const { app, doc, arm } = loadApp();
    const { pane } = arm();
    pane.requestFullscreen = () => Promise.reject(new Error('denied'));
    app.enterLiveFullscreen(TASK);
    await sleep(0); // let the rejection reach .catch(enterCssFullscreen)
    assert.equal(app.liveInput.on, true);
    assert.equal(app.liveInput.fallback, true);
    assert.ok(pane.classes.has('live-fullscreen'));
    app.exitLiveFullscreen();
    assert.equal(doc.fullscreenElement, null);
  });
});

// --- gesture → command mapping --------------------------------------------------------

describe('gesture → command mapping', () => {
  // Pane fixture: img paints 400×200 CSS px at (0,0); the page is 800×400, so
  // displayed→page is a clean 2× scale in both axes.
  function armedFullscreen() {
    const h = loadApp();
    h.arm();
    h.app.enterLiveFullscreen(TASK);
    return h;
  }

  it('tap → POST {type:tap, x, y} in page pixels with the bearer header, after the double-tap delay', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    // v3: the tap waits out the ~280ms double-tap window before posting.
    assert.equal(calls.length, 0, 'the tap must not post before the disambiguation window closes');
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/v1/live/' + TASK + '/input');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(calls[0].opts.headers?.['Authorization'], 'Bearer sess-tok');
    assert.deepEqual(bodies()[0], { type: 'tap', x: 200, y: 100 });
    app.exitLiveFullscreen();
  });

  it('mouse click under 10px is a tap too', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveMouseDown(ev({ clientX: 40, clientY: 40 }));
    app.onLiveMouseUp(ev({ clientX: 44, clientY: 43 }));
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], { type: 'tap', x: 88, y: 86 });
    app.exitLiveFullscreen();
  });

  it('swipe past 10px becomes a scroll carrying page-pixel deltas', () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    app.onLiveTouchMove(ev({ touches: [pt(100, 60)] })); // finger up 40 → content down 40
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], {
      type: 'scroll',
      x: 200, // toPagePoint(100, 60)
      y: 120,
      deltaX: 0,
      deltaY: 80, // 40 displayed px × 2 page scale
    });
    app.exitLiveFullscreen();
  });

  it('rapid scrolls collapse into the <=20/s flush', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    assert.equal(calls.length, 1, 'the first of the burst sends immediately');
    await sleep(app.LIVE_SCROLL_FLUSH_MS + 30);
    assert.equal(calls.length, 2, 'the merged remainder flushes once');
    assert.deepEqual(bodies()[1], { type: 'scroll', x: 200, y: 200, deltaX: 0, deltaY: 240 });
    app.exitLiveFullscreen();
  });

  it('touch: press-and-hold ~400ms then move → dragstart, dragmove..., dragend (serialized)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    // Wait for drag arm (400ms)
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    // Move — should send dragstart; the first dragmove rides the serializer
    // behind it (wp-fix-lp: drag-phase commands never leave in parallel).
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    assert.equal(calls.length, 1, 'dragstart posts first, dragmove queues behind it');
    assert.deepEqual(bodies()[0], { type: 'dragstart', x: 200, y: 200 });
    await sleep(0); // dragstart settled -> queued dragmove posts
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'dragmove');
    // Second move — should coalesce into one dragmove flush
    app.onLiveTouchMove(ev({ touches: [pt(140, 120)] }));
    await sleep(0);
    assert.equal(calls.length, 2, 'dragmove coalesced');
    // End — should send dragend
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(140, 120)] }));
    await sleep(app.LIVE_DRAG_FLUSH_MS + 40); // queued coalesced move, then dragend
    assert.equal(calls.length, 4);
    assert.equal(bodies()[2].type, 'dragmove');
    assert.equal(bodies()[3].type, 'dragend');
    assert.deepEqual(bodies()[3], { type: 'dragend', x: 280, y: 240 });
    app.exitLiveFullscreen();
  });

  it('touch: press-and-hold, no movement, lift → longpress posted at lift (not at the timer, not drag)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    // Hold past both thresholds: drag arms at 400ms, longpress becomes READY at
    // 600ms — wp-fix-lp: the longpress POST waits for the lift, so a finger
    // that holds then drags never emits a spurious longpress.
    await sleep(app.LIVE_LONGPRESS_MS + 80);
    assert.equal(calls.length, 0, 'nothing posts while the finger is still down');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 100)] }));
    assert.equal(calls.length, 1, 'exactly one command leaves at lift');
    assert.equal(bodies()[0].type, 'longpress');
    assert.equal(bodies()[0].x, 200);
    assert.equal(bodies()[0].y, 200);
    assert.ok((bodies()[0].durationMs as number) >= app.LIVE_LONGPRESS_MS);
    app.exitLiveFullscreen();
  });

  it('touch: hold 700ms then move → dragstart/dragmove, NO longpress', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(700); // past the 600ms longpress threshold AND the 400ms arm
    assert.equal(calls.length, 0, 'the hold itself posts nothing');
    app.onLiveTouchMove(ev({ touches: [pt(130, 115)] }));
    assert.equal(calls.length, 1);
    assert.equal(bodies()[0].type, 'dragstart', 'movement after the hold is a drag, not a longpress');
    await sleep(0); // queued first dragmove posts once dragstart settles
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'dragmove');
    assert.ok(!bodies().some((b) => b.type === 'longpress'), 'no longpress ever posted');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(130, 115)] }));
    await sleep(app.LIVE_DRAG_FLUSH_MS + 40);
    assert.equal(bodies().filter((b) => b.type === 'longpress').length, 0);
    assert.equal(bodies().at(-1)?.type, 'dragend');
    app.exitLiveFullscreen();
  });

  it('mouse: a plain left-button drag is a REAL drag immediately — no hold needed (replaces the old drag-scroll)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveMouseDown(ev({ clientX: 100, clientY: 100 }));
    // wp-fix-lp defect 4: on a take-over frame at 1x, a mouse drag is page
    // input the moment it passes LIVE_TAP_MAX_PX — the old 400ms arm made a
    // plain drag scroll the page instead. Wheel still scrolls.
    app.onLiveMouseMove(ev({ clientX: 120, clientY: 110, buttons: 1 }));
    assert.equal(calls.length, 1, 'dragstart posts on the first move past 10px');
    assert.deepEqual(bodies()[0], { type: 'dragstart', x: 200, y: 200 });
    await sleep(0); // queued first dragmove posts once dragstart settles
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'dragmove');
    // More moves coalesce while armed; mouseup drains them then sends dragend.
    app.onLiveMouseMove(ev({ clientX: 130, clientY: 115, buttons: 1 }));
    app.onLiveMouseMove(ev({ clientX: 140, clientY: 120, buttons: 1 }));
    app.onLiveMouseUp(ev({ clientX: 140, clientY: 120, buttons: 0 }));
    await sleep(0);
    assert.equal(calls.length, 4, 'coalesced move + dragend ride the serializer');
    assert.equal(bodies()[3].type, 'dragend');
    assert.deepEqual(bodies()[3], { type: 'dragend', x: 280, y: 240 });
    assert.equal(app.liveInput.mouse, null, 'mouseup leaves no gesture state');
    app.exitLiveFullscreen();
  });

  it('mouse: while zoomed a drag pans the LOCAL view (no POSTs); a click still taps; wheel still scrolls', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.liveView.s = 2;
    app.liveView.tx = -50;
    app.liveView.ty = -50;
    app.onLiveMouseDown(ev({ clientX: 100, clientY: 100 }));
    app.onLiveMouseMove(ev({ clientX: 120, clientY: 110, buttons: 1 }));
    app.onLiveMouseUp(ev({ clientX: 120, clientY: 110, buttons: 0 }));
    assert.equal(app.liveView.tx, -30);
    assert.equal(app.liveView.ty, -40);
    assert.equal(calls.length, 0, 'a zoomed mouse drag is a local pan — nothing POSTs');
    // Back at 1x a sub-10px click is the (delayed) tap.
    app.liveView.s = 1;
    app.liveView.tx = 0;
    app.liveView.ty = 0;
    app.onLiveMouseDown(ev({ clientX: 40, clientY: 40 }));
    app.onLiveMouseUp(ev({ clientX: 44, clientY: 43 }));
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], { type: 'tap', x: 88, y: 86 });
    // And a plain wheel tick still maps to remote scroll.
    app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'scroll');
    app.exitLiveFullscreen();
  });

  it('mouse: buttons released off-frame mid-drag still sends dragend (remote button never sticks)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveMouseDown(ev({ clientX: 100, clientY: 100 }));
    app.onLiveMouseMove(ev({ clientX: 120, clientY: 110, buttons: 1 }));
    assert.equal(calls.length, 1);
    // The button comes up while the cursor is off the img: the next move event
    // reports buttons:0 with no mouseup on the element.
    app.onLiveMouseMove(ev({ clientX: 130, clientY: 115, buttons: 0 }));
    await sleep(app.LIVE_DRAG_FLUSH_MS + 40);
    const types = bodies().map((b) => b.type);
    assert.ok(types.includes('dragend'), 'dragend posted even without an on-frame mouseup');
    assert.equal(app.liveInput.mouse, null);
    app.exitLiveFullscreen();
  });

  it('dragmove coalesces like scroll (<=20/s)', async () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    app.onLiveTouchMove(ev({ touches: [pt(110, 105)] }));
    app.onLiveTouchMove(ev({ touches: [pt(115, 108)] }));
    app.onLiveTouchMove(ev({ touches: [pt(118, 110)] }));
    // Should only have dragstart + one dragmove (coalesced); the move queues
    // behind the serialized start for one microtask hop.
    assert.equal(calls.length, 1);
    await sleep(0);
    assert.equal(calls.length, 2);
    await sleep(app.LIVE_DRAG_FLUSH_MS + 40);
    // Flushed dragmove
    assert.equal(calls.length, 3);
    assert.equal(bodies()[2].type, 'dragmove');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(118, 110)] }));
    await sleep(0);
    assert.equal(calls.length, 4);
    assert.equal(bodies()[3].type, 'dragend');
    app.exitLiveFullscreen();
  });

  it('two-finger spread zooms the LOCAL view — the img transform tracks live and no remote pinch leaves', () => {
    const { app, calls, arm } = loadApp();
    const { img } = arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveTouchStart(ev({ touches: [pt(100, 100), pt(200, 100)] })); // dist0 100, mid (150,100)
    app.onLiveTouchMove(ev({ touches: [pt(100, 100), pt(300, 100)] })); // dist 200, mid (200,100)
    assert.equal(calls.length, 0, 'pinch is a view gesture — no remote pinch command');
    // s' = s0 * dist/dist0 = 2; anchored on the current midpoint:
    // tx' = f.x - (fPrev.x - tx) * s'/s = 200 - 150*2 = -100
    assert.equal(app.liveView.s, 2);
    assert.equal(app.liveView.tx, -100);
    assert.equal(app.liveView.ty, -100);
    assert.match(img.style.transform, /translate3d\(-100px,-100px,0\) scale\(2\)/);
    app.onLiveTouchEnd(ev({ touches: [pt(100, 100)], changedTouches: [pt(300, 100)] }));
    assert.equal(calls.length, 0);
    app.exitLiveFullscreen();
  });

  it('double-click toggles LOCAL zoom instead of a remote doubletap', () => {
    const { app, calls, arm } = loadApp();
    const { img } = arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveDblClick(ev({ clientX: 50, clientY: 25 }));
    assert.equal(calls.length, 0, 'no remote doubletap leaves the client');
    assert.equal(app.liveView.s, app.LIVE_DBLTAP_ZOOM);
    assert.match(img.style.transform, /scale\(2\.5\)/);
    app.exitLiveFullscreen();
  });

  it('typing in the field sends only the inserted delta as {type:type}', () => {
    const { app, calls, bodies, arm: _arm } = armedFullscreen();
    void _arm;
    app.liveInput.typeInput.value = 'he';
    app.onLiveTypeInput();
    app.liveInput.typeInput.value = 'hello';
    app.onLiveTypeInput();
    assert.deepEqual(bodies(), [
      { type: 'type', text: 'he' },
      { type: 'type', text: 'llo' },
    ]);
    assert.equal(calls.length, 2);
    app.exitLiveFullscreen();
  });

  it('a non-printable keydown forwards a {type:key} command with modifiers', () => {
    const { app, calls, bodies } = armedFullscreen();
    app.onLiveKeyDown(
      ev({ key: 'Enter', code: 'Enter', target: app.liveInput.typeInput, ctrlKey: true })
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], {
      type: 'key',
      key: 'Enter',
      code: 'Enter',
      modifiers: ['Control'],
    });
    app.exitLiveFullscreen();
  });

  it('Enter in the address field navigates; its other keys stay local', () => {
    const { app, calls, bodies } = armedFullscreen();
    app.liveInput.urlInput.value = 'https://example.com/';
    app.onLiveKeyDown(ev({ key: 'a', target: app.liveInput.urlInput }));
    assert.equal(calls.length, 0, 'address-field typing must not reach the page');
    app.onLiveKeyDown(ev({ key: 'Enter', target: app.liveInput.urlInput }));
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], { type: 'navigate', url: 'https://example.com/' });
    app.exitLiveFullscreen();
  });
});

// --- drag send-path: cap bypass + serialization (wp-fix-lp defects 1-2) -------
//
// The in-flight cap may never drop dragstart/dragend — a lost dragend leaves
// the remote mouse button pressed. And all drag-phase commands of one gesture
// ride ONE serialized lane: a POST starts only after the previous drag-phase
// POST settled, so the bridge can never see mouseMoved before mousePressed.

describe('drag send-path (wp-fix-lp)', () => {
  function armedFullscreen() {
    const h = loadApp();
    h.arm();
    h.app.enterLiveFullscreen(TASK);
    return h;
  }

  it('defect 1: at the in-flight cap a dragend is posted anyway, a tap is still dropped', async () => {
    const { app, calls, bodies } = armedFullscreen();
    const d = deferredFetch(app, calls);
    for (let i = 0; i < 8; i++) app.postInput({ type: 'key', key: 'x', code: 'x', modifiers: [] });
    assert.equal(calls.length, 8, 'eight slow POSTs fill the cap');
    assert.equal(app.liveInput.inFlight, 8);
    // The exemption is narrow: a non-drag command at the cap still drops.
    assert.equal(app.postInput({ type: 'tap', x: 1, y: 1 }), false);
    assert.equal(calls.length, 8, 'tap at the cap is dropped');
    // dragend is never dropped — it bypasses the cap and leaves immediately.
    assert.equal(app.postInput({ type: 'dragend', x: 5, y: 6 }), true);
    assert.equal(calls.length, 9, 'dragend posts past the cap');
    assert.deepEqual(bodies()[8], { type: 'dragend', x: 5, y: 6 });
    // dragstart is equally exempt — but it serializes behind the in-flight
    // dragend rather than racing it.
    assert.equal(app.postInput({ type: 'dragstart', x: 1, y: 2 }), true);
    assert.equal(calls.length, 9, 'dragstart waits behind the in-flight dragend');
    d.releaseAt(8); // settle the dragend
    await sleep(0);
    assert.equal(calls.length, 10, 'dragstart posts once the lane is free');
    assert.equal(bodies()[9].type, 'dragstart');
    // dragmove at the cap still coalesces into pendingDrag (unchanged).
    app.postInput({ type: 'dragmove', x: 3, y: 4, deltaX: 1, deltaY: 1 });
    assert.ok(app.liveInput.pendingDrag, 'a capped dragmove still merges');
    d.releaseAll();
    await sleep(0);
    app.exitLiveFullscreen();
  });

  it('defect 2: the dragmove body is not requested until the dragstart POST settled', async () => {
    const { app, calls, bodies } = armedFullscreen();
    const d = deferredFetch(app, calls);
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    assert.equal(calls.length, 1, 'only dragstart is in flight');
    assert.equal(bodies()[0].type, 'dragstart');
    await sleep(20); // well past any naive parallel send
    assert.equal(calls.length, 1, 'the dragmove was NOT requested while dragstart was pending');
    d.releaseAt(0); // the dragstart settles
    await sleep(0);
    assert.equal(calls.length, 2, 'the queued dragmove posts right after dragstart settles');
    assert.equal(bodies()[1].type, 'dragmove');
    d.releaseAll();
    await sleep(0);
    app.exitLiveFullscreen();
  });

  it('defect 2: a dragend queued behind a slow dragmove is requested only after it settles', async () => {
    const { app, calls, bodies } = armedFullscreen();
    const d = deferredFetch(app, calls);
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    assert.equal(calls.length, 1); // dragstart in flight
    d.releaseAt(0);
    await sleep(0);
    assert.equal(calls.length, 2); // first dragmove in flight now
    assert.equal(bodies()[1].type, 'dragmove');
    // Lift while the dragmove is still in flight: dragend must wait its turn.
    // (dragend posts the gesture's last tracked point, here the 120,110 move.)
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(120, 110)] }));
    assert.equal(calls.length, 2, 'dragend queues behind the in-flight dragmove');
    d.releaseAll();
    await sleep(0);
    assert.equal(calls.length, 3, 'dragend posts after the dragmove settled');
    assert.equal(bodies()[2].type, 'dragend');
    assert.deepEqual(bodies()[2], { type: 'dragend', x: 240, y: 220 });
    app.exitLiveFullscreen();
  });

  it('defect 2: a newer dragmove replaces the queued one (latest wins), dragend drains the coalesced move first', async () => {
    const { app, calls, bodies } = armedFullscreen();
    const d = deferredFetch(app, calls);
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    await sleep(app.LIVE_DRAG_ARM_MS + 50);
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] })); // dragstart in flight, move-1 queued
    await sleep(0);
    // Three more moves inside the 50ms window coalesce into pendingDrag...
    app.onLiveTouchMove(ev({ touches: [pt(130, 115)] }));
    app.onLiveTouchMove(ev({ touches: [pt(135, 118)] }));
    app.onLiveTouchMove(ev({ touches: [pt(140, 120)] }));
    assert.equal(calls.length, 1, 'everything waits on the in-flight dragstart');
    // ...and lift drains the coalesced move BEFORE the dragend, in order —
    // the stale queued move-1 is superseded by the newer coalesced point
    // (the dragend carries the final point anyway, so dropping move-1 is
    // the brief's allowed stale-drop).
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(140, 120)] }));
    assert.equal(calls.length, 1);
    d.releaseAt(0); // dragstart settles -> the drained coalesced move goes next
    await sleep(0);
    assert.equal(calls.length, 2);
    assert.equal(bodies()[1].type, 'dragmove');
    assert.equal(bodies()[1].x, 280, 'latest wins: the coalesced newest point, not move-1');
    d.releaseAll(); // that move settles -> dragend leaves last, in order
    await sleep(0);
    assert.equal(calls.length, 3);
    const types = bodies().map((b) => b.type);
    assert.deepEqual(types, ['dragstart', 'dragmove', 'dragend']);
    assert.deepEqual(bodies()[2], { type: 'dragend', x: 280, y: 240 });
    app.exitLiveFullscreen();
  });
});

// --- escape → exit ---------------------------------------------------------------------

describe('Escape key', () => {
  it('sends the key to the page AND exits fullscreen, detaching listeners', () => {
    const { app, calls, bodies, arm } = loadApp();
    const { img, pane, typeInput } = arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveKeyDown(ev({ key: 'Escape', code: 'Escape', target: typeInput }));
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], {
      type: 'key',
      key: 'Escape',
      code: 'Escape',
      modifiers: [],
    });
    assert.equal(app.liveInput.on, false, 'Escape left fullscreen');
    // The img's view-gesture listeners are mount-attached — only the
    // fullscreen-scoped remote listeners (pane keydown, type-field input)
    // detach on exit.
    assert.equal(pane.listenerCount() + typeInput.listenerCount(), 0);
    assert.equal(img.listenerCount(), 10, 'view listeners (9 gesture + spinner load) persist — they are not input capture');
    // And the gate holds again: a tap after the exit sends nothing.
    app.onLiveTouchStart(ev({ touches: [pt(10, 10)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(10, 10)] }));
    assert.equal(calls.length, 1);
  });
});

// --- coordinate mapping ------------------------------------------------------------------

describe('toPagePoint coordinate mapping', () => {
  it('maps through the DISPLAYED frame size, not a stale status dims report', () => {
    const { app, arm } = loadApp();
    // The status poll lags a frame-size change by up to ~2 s: it still says
    // 1600x800 while the frame on screen (natural 800x400) is the new size.
    // Mapping through the stale report put every tap off by the size ratio.
    arm({ dims: { w: 1600, h: 800 } });
    assert.deepEqual(app.toPagePoint(200, 100), { x: 400, y: 200 });
  });

  it('uses the status dims only while the image has no decoded size yet', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: { w: 1600, h: 800 } });
    img.naturalWidth = 0;
    img.naturalHeight = 0;
    assert.deepEqual(app.toPagePoint(200, 100), { x: 800, y: 400 });
  });

  it('falls back to the img natural size when no dims were reported', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: null });
    app.liveWatch.dims.delete(TASK);
    img.naturalWidth = 1000;
    img.naturalHeight = 500;
    assert.deepEqual(app.toPagePoint(200, 100), { x: 500, y: 250 });
  });

  it('object-fit:contain letterboxing: the painted rect, not the element box, maps', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: null });
    app.liveWatch.dims.delete(TASK);
    // v3: the painted rect comes from transform-immune layout values — the
    // img is 400×200 offset in the viewport, the square frame letterboxes to
    // 200×200 centered inside it.
    img.naturalWidth = 800;
    img.naturalHeight = 800;
    assert.deepEqual(app.toPagePoint(200, 100), { x: 400, y: 400 });
  });

  it('a tap in the letterbox clamps onto the page edge, never a 400', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: null });
    app.liveWatch.dims.delete(TASK);
    img.naturalWidth = 800;
    img.naturalHeight = 800; // painted 200×200 at left=100: x<100 is outside the frame
    assert.deepEqual(app.toPagePoint(50, 100), { x: 0, y: 400 });
    assert.deepEqual(app.toPagePoint(350, 100), { x: 800, y: 400 });
  });

  it('returns null before any frame paints (zero-size layout box)', () => {
    const { app, arm } = loadApp();
    const { img } = arm({ dims: null });
    app.liveWatch.dims.delete(TASK);
    img.offsetWidth = 0;
    img.offsetHeight = 0;
    assert.equal(app.toPagePoint(10, 10), null);
  });
});

// --- local view-zoom (AI-246 v3) ------------------------------------------------
//
// The frame image owns pinch/pan/double-tap/ctrl-wheel — they move the LOCAL
// view transform and must never become remote commands. The pane fixture:
// viewport/img 400×200 CSS px at (0,0), page 800×400 — 2× at scale 1.

describe('local view-zoom (AI-246 v3)', () => {
  it('double-tap toggles zoom and swallows the pending tap — zero POSTs', async () => {
    const { app, calls, arm } = loadApp();
    const { img } = arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveTouchStart(ev({ touches: [pt(150, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(150, 100)] }));
    app.onLiveTouchStart(ev({ touches: [pt(150, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(150, 100)] }));
    assert.equal(app.liveView.s, app.LIVE_DBLTAP_ZOOM, 'the second tap in the window zooms to 2.5x');
    assert.match(img.style.transform, /scale\(2\.5\)/);
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0, 'the first tap\'s delayed send was cancelled — neither tap reached the page');
    app.exitLiveFullscreen();
  });

  it('a tap while zoomed maps to page coords through the inverse transform', async () => {
    const { app, calls, bodies, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    // A known view: s=2, tx=-200, ty=-100 — client (200,100) inverts to
    // layout ((200+200)/2, (100+100)/2) = (200,100); painted 400×200 at (0,0)
    // over an 800×400 page → (400,200) page px.
    app.liveView.s = 2;
    app.liveView.tx = -200;
    app.liveView.ty = -100;
    app.onLiveTouchStart(ev({ touches: [pt(200, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(200, 100)] }));
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    assert.deepEqual(bodies()[0], { type: 'tap', x: 400, y: 200 });
    app.exitLiveFullscreen();
  });

  it('one-finger drag pans while zoomed (zero POSTs) and remote-scrolls at 1x', () => {
    const { app, calls, bodies, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    // At 1x the drag is the unchanged v2 remote scroll.
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    app.onLiveTouchMove(ev({ touches: [pt(100, 60)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 60)] }));
    assert.equal(calls.length, 1);
    assert.equal(bodies()[0].type, 'scroll');
    // Zoomed, the same drag is a local pan: finger +20/+10 moves the view.
    app.liveView.s = 2;
    app.liveView.tx = -50;
    app.liveView.ty = -50;
    calls.length = 0;
    app.onLiveTouchStart(ev({ touches: [pt(100, 100)] }));
    app.onLiveTouchMove(ev({ touches: [pt(120, 110)] }));
    assert.equal(app.liveView.tx, -30);
    assert.equal(app.liveView.ty, -40);
    assert.equal(calls.length, 0, 'a pan is a view gesture — nothing POSTs');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(120, 110)] }));
    assert.equal(calls.length, 0);
    app.exitLiveFullscreen();
  });

  it('watch-only: pinch and double-tap zoom locally, zero input POSTs of any kind', async () => {
    const { app, calls, arm } = loadApp();
    arm(); // never enters fullscreen — liveInput.on stays false
    app.onLiveTouchStart(ev({ touches: [pt(100, 100), pt(200, 100)] }));
    app.onLiveTouchMove(ev({ touches: [pt(100, 100), pt(300, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [pt(100, 100)], changedTouches: [pt(300, 100)] }));
    assert.equal(app.liveView.s, 2, 'pinch zooms the local view in watch-only');
    app.onLiveTouchStart(ev({ touches: [pt(150, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(150, 100)] }));
    app.onLiveTouchStart(ev({ touches: [pt(150, 100)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(150, 100)] }));
    assert.equal(app.liveView.s, 1, 'double-tap toggles a zoomed view back to 1x');
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0, 'watch-only produced no input POSTs of any kind');
  });

  it('ctrl+wheel zooms locally at the cursor — the desktop trackpad-pinch path', () => {
    const { app, calls, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    app.onLiveWheel(ev({ clientX: 200, clientY: 100, deltaX: 0, deltaY: -120, deltaMode: 0, ctrlKey: true }));
    assert.ok(app.liveView.s > 1, 'ctrl+wheel zoomed the local view');
    assert.equal(calls.length, 0, 'ctrl+wheel is a view gesture — no remote scroll');
    app.exitLiveFullscreen();
  });

  it('a plain wheel still remote-scrolls while zoomed', () => {
    const { app, calls, bodies, arm } = loadApp();
    arm();
    app.enterLiveFullscreen(TASK);
    app.liveView.s = 2;
    app.onLiveWheel(ev({ clientX: 100, clientY: 100, deltaX: 0, deltaY: 120, deltaMode: 0 }));
    assert.equal(calls.length, 1);
    assert.equal(bodies()[0].type, 'scroll');
    app.exitLiveFullscreen();
  });

  it('zoom resets on a reported dims change, a task switch, and window resize', () => {
    const { app, arm, doc, win } = loadApp();
    arm();
    app.liveView.s = 3;
    app.liveView.tx = -50;
    app.noteLiveDims(TASK, 800, 400); // identical dims — no reset
    assert.equal(app.liveView.s, 3);
    app.noteLiveDims(TASK, 1024, 768); // the remote page navigated/resized
    assert.equal(app.liveView.s, 1);
    assert.equal(app.liveView.tx, 0);
    // Task switch: mounting a different task's pane drops the saved view.
    app.liveView.s = 4;
    doc.byId.set('live-slot-vi-other', makeElement('div', doc, false));
    app.mountLivePane('vi-other');
    assert.equal(app.liveView.s, 1);
    assert.equal(app.liveView.taskId, 'vi-other');
    // Window resize while zoomed: the listener arms only while s > 1.
    app.onLiveDblClick(ev({ clientX: 100, clientY: 50 }));
    assert.equal(app.liveView.s, app.LIVE_DBLTAP_ZOOM);
    win.fire('resize');
    assert.equal(app.liveView.s, 1, 'a window resize while zoomed resets the view');
  });

  it('the zoom is view state, not input state — it survives fullscreen enter/exit', () => {
    const { app, arm } = loadApp();
    arm();
    app.liveView.s = 2;
    app.enterLiveFullscreen(TASK);
    app.exitLiveFullscreen();
    assert.equal(app.liveView.s, 2, 'exitLiveFullscreen must not reset liveView');
  });
});

// --- tap marker + gesture safety (2026-10-14) -----------------------------------------
// Pinned end to end by scratch/tapfix/gest.mjs (real Chrome, Android-like
// emulation, 412x915 and 915x412); these cover the same contracts against the
// mock DOM so a regression fails in the unit gate too.

describe('tap marker + gesture safety', () => {
  function armedFullscreen() {
    const h = loadApp();
    const els = h.arm();
    h.app.enterLiveFullscreen(TASK);
    return { ...h, ...els };
  }
  const marks = (viewport: MockElement): MockElement[] => {
    const layer = (viewport as unknown as { __liveMarks?: MockElement }).__liveMarks;
    return layer ? (layer.children as MockElement[]) : [];
  };

  it('a SENT tap draws a marker at the posted page point mapped back to layout space', async () => {
    const { app, calls, bodies, viewport } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    assert.equal(marks(viewport).length, 0, 'no marker until the tap actually posts');
    await sleep(app.LIVE_DBLTAP_MS + 30);
    assert.equal(calls.length, 1);
    const m = marks(viewport);
    assert.equal(m.length, 1);
    // page (200,100) on an 800x400 page painted 400x200 at (0,0) -> layout (100,50)
    assert.deepEqual(bodies()[0], { type: 'tap', x: 200, y: 100 });
    assert.equal(m[0].style.left, '100px');
    assert.equal(m[0].style.top, '50px');
    assert.equal(m[0].className, 'live-mark');
    app.exitLiveFullscreen();
  });

  it('a longpress marker is the filled variant drawn at lift, replacing the arm marker; a swallowed double-tap draws none', async () => {
    const { app, calls, viewport } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    // 400ms: the drag-arm marker appears (the filled longpress marker waits for lift).
    await sleep(app.LIVE_DRAG_ARM_MS + 60);
    assert.equal(marks(viewport).length, 1);
    assert.equal(marks(viewport)[0].className, 'live-mark', 'the arm marker is the plain ring');
    const armMark = marks(viewport)[0];
    await sleep(app.LIVE_LONGPRESS_MS - app.LIVE_DRAG_ARM_MS + 40);
    assert.equal(calls.length, 0, 'wp-fix-lp: no longpress POST while the finger is down');
    assert.equal(marks(viewport).length, 1, 'still just the arm marker before lift');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    assert.equal(calls.length, 1);
    // defect 5: the SPECIFIC arm-mark element is removed through the DOM —
    // Array.isArray(HTMLCollection) is false on a real DOM, so the old
    // children-clear never ran there; only a real removal passes on both.
    assert.equal(armMark.removed, true, 'the arm-mark element itself was removed');
    assert.equal(armMark.parent, null);
    assert.equal(marks(viewport).length, 1, 'only the longpress marker remains');
    assert.equal(marks(viewport)[0].className, 'live-mark live-mark-long');
    app.exitLiveFullscreen();
    // double-tap: both taps swallowed into local zoom
    const h = armedFullscreen();
    for (let i = 0; i < 2; i++) {
      h.app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
      h.app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    }
    await sleep(h.app.LIVE_DBLTAP_MS + 30);
    assert.equal(h.calls.length, 0);
    assert.equal(marks(h.viewport).length, 0);
    assert.equal(h.app.liveView.s, h.app.LIVE_DBLTAP_ZOOM);
    h.app.exitLiveFullscreen();
  });

  it('a second finger landing inside the double-tap window cancels the queued tap', async () => {
    const { app, calls } = armedFullscreen();
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    assert.ok(app.liveInput.pendingTap, 'the tap is queued');
    app.onLiveTouchStart(ev({ touches: [pt(60, 50), pt(160, 50)] })); // pinch begins
    assert.equal(app.liveInput.pendingTap, null, 'multi-touch voids the pending tap');
    app.onLiveTouchEnd(ev({ touches: [pt(60, 50)], changedTouches: [pt(160, 50)] })); // 2nd finger lifts first
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(60, 50)] }));
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0, 'a pinch never posts a tap');
    app.exitLiveFullscreen();
  });

  it('a layout change voids the in-flight gesture, the queued tap, and taps right after it', async () => {
    const { app, calls, win } = armedFullscreen();
    (win as any).innerWidth = 400;
    (win as any).innerHeight = 800;
    // 1) queued tap, then rotation
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    (win as any).innerWidth = 800;
    (win as any).innerHeight = 400;
    win.fire('resize');
    assert.equal(app.liveInput.pendingTap, null, 'resize cancels the queued tap');
    // 2) finger down across a rotation
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    (win as any).innerWidth = 400;
    (win as any).innerHeight = 800;
    win.fire('resize');
    assert.equal(app.liveInput.touch, null, 'resize cancels the in-flight gesture');
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    // 3) a fresh tap inside the quiet window is ignored
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    assert.equal(app.liveInput.pendingTap, null, 'taps ~immediately after a resize are ignored');
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0);
    // 4) once the quiet window passes, taps work again
    await sleep(320);
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 1);
    app.exitLiveFullscreen();
  });

  it('a layout change the resize event has not reported yet still voids the tap (signature check)', async () => {
    const { app, calls, win } = armedFullscreen();
    (win as any).innerWidth = 400;
    (win as any).innerHeight = 800;
    app.onLiveTouchStart(ev({ touches: [pt(100, 50)] }));
    (win as any).innerWidth = 800; // rotated; no resize event delivered
    (win as any).innerHeight = 400;
    app.onLiveTouchEnd(ev({ touches: [], changedTouches: [pt(100, 50)] }));
    await sleep(app.LIVE_DBLTAP_MS + 40);
    assert.equal(calls.length, 0);
    app.exitLiveFullscreen();
  });
});

// --- loading indicator (connecting / reconnecting) --------------------------------
//
// Drives the REAL mountLivePane and the real img 'load' listener it registers
// (the producer of the first-frame signal), then asserts what the operator
// would see: the status overlay's text/visibility and the viewport floor class.

describe('loading indicator', () => {
  const spinnerOf = (viewport: MockElement) =>
    (viewport.children as MockElement[]).find((c) => String(c.className).includes('live-spinner'))!;
  const textOf = (sp: MockElement) => (sp.querySelector('.live-spinner-text') as any).textContent;

  it('mounts as an accessible status overlay inside the viewport, "Connecting to the screen…" until a frame loads', () => {
    const h = loadApp();
    const { viewport } = h.arm();
    h.app.syncLiveSpinner();
    const sp = spinnerOf(viewport);
    assert.ok(sp, 'spinner is a child of .live-viewport');
    assert.equal(sp.attrs.role, 'status');
    assert.equal(sp.attrs['aria-live'], 'polite');
    assert.equal((sp as any).hidden, false);
    assert.equal(textOf(sp), 'Connecting to the screen…');
    assert.ok(viewport.classList.contains('live-loading'), 'viewport holds a floor height with no frame yet');
  });

  it('the img load event (first decoded frame) hides it and drops the floor', () => {
    const h = loadApp();
    const { img, viewport } = h.arm();
    h.app.syncLiveSpinner();
    assert.equal(h.app.liveWatch.hasFrame, false);
    img.dispatch('load', {});
    assert.equal(h.app.liveWatch.hasFrame, true);
    const sp = spinnerOf(viewport);
    assert.equal((sp as any).hidden, true);
    assert.equal(viewport.classList.contains('live-loading'), false);
  });

  it('no new frame for LIVE_STALL_MS shows the lighter "Reconnecting…" overlay; the next frame clears it', () => {
    const h = loadApp();
    const { img, viewport } = h.arm();
    img.dispatch('load', {});
    const sp = spinnerOf(viewport);
    h.app.liveWatch.lastFrameAt = Date.now() - (h.app.LIVE_STALL_MS - 2000);
    h.app.syncLiveSpinner();
    assert.equal((sp as any).hidden, true, 'not stalled yet');
    h.app.liveWatch.lastFrameAt = Date.now() - (h.app.LIVE_STALL_MS + 500);
    h.app.syncLiveSpinner();
    assert.equal((sp as any).hidden, false);
    assert.equal(textOf(sp), 'Reconnecting…');
    assert.ok(sp.classList.contains('live-spinner-lite'));
    assert.equal(viewport.classList.contains('live-loading'), false, 'last frame stays; no floor');
    img.dispatch('load', {});
    assert.equal((sp as any).hidden, true);
    assert.equal(sp.classList.contains('live-spinner-lite'), false);
  });

  it('deactivating the pane resets the first-frame state, so the next pane connects afresh', () => {
    const h = loadApp();
    const { img } = h.arm();
    img.dispatch('load', {});
    h.app.deactivateLive(TASK);
    assert.equal(h.app.liveWatch.hasFrame, false);
    assert.equal(h.app.liveWatch.spinner, null);
    assert.equal(h.app.liveWatch.spinnerMode, null);
  });

  it('CSS: overlay never takes a tap, honours reduced motion', () => {
    const css = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');
    const rule = css.match(/\.live-spinner \{[^}]*\}/);
    assert.ok(rule && /pointer-events:\s*none/.test(rule[0]), '.live-spinner is pointer-events:none');
    assert.match(css, /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.live-spinner-ring \{[^}]*animation/);
  });
});
