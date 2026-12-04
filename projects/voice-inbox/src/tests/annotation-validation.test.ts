/**
 * annotation-validation.test.ts — WP-A7 V1/V2/V3 (OD-2 bare highlights are
 * impossible).
 *
 * Loads the REAL app.js whole (annotation-capture.test.ts idiom) and drives
 * the real comment sheet and review sheet:
 *   V1  Save is disabled with an empty comment and no recording, with a plain
 *       hint line; typing enables it.
 *   V2  the review sheet's Send refuses a bare annotation and names which.
 *   V3  a highlight closed without Save is not kept as a draft.
 *
 * V2 can-fail witness (pre-A7 app.js): Send submits the bare annotation —
 * createTask is called, and no refusal notice appears.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, '..', '..');
const APP_SRC = readFileSync(process.env.APP_JS || join(PKG_ROOT, 'public', 'app.js'), 'utf8'); // APP_JS: mutation-proof override
const CORE_SRC = readFileSync(join(PKG_ROOT, 'public', 'annotate-core.js'), 'utf8');

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- Mock DOM -----------------------------------------------------------------

function makeMockEl(tag: string): any {
  const el: any = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    className: '',
    id: '',
    attrs: {},
    children: [] as any[],
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    isConnected: false,
    removed: false,
    offsetWidth: 0,
    offsetHeight: 0,
    firstElementChild: null as any,
    lastElementChild: null as any,
    parentNode: null as any,
    listeners: {},
    setAttribute(k: string, v: string) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); },
    getAttribute(k: string) { return this.attrs[k] ?? null; },
    appendChild(child: any) { child.parentNode = this; this.children.push(child); return child; },
    append(...kids: any[]) {
      for (const k of kids.flat(Infinity)) {
        if (k == null || k === false) continue;
        if (typeof k === 'string') this.children.push({ nodeType: 3, textContent: k });
        else { k.parentNode = this; this.children.push(k); }
      }
    },
    replaceChildren(...kids: any[]) { this.children = []; this.append(...kids); },
    remove() { this.removed = true; },
    removeChild(child: any) { this.children = this.children.filter((c: any) => c !== child); return child; },
    insertBefore(child: any, ref: any) {
      const i = ref ? this.children.indexOf(ref) : 0;
      if (i === -1) this.children.push(child); else this.children.splice(i, 0, child);
      child.parentNode = this; return child;
    },
    replaceWith() { this.removed = true; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }; },
    focus() {},
    click() { for (const fn of this.listeners.click || []) fn(); },
    addEventListener(t: string, fn: any) { (this.listeners[t] ||= []).push(fn); },
    removeEventListener() {},
  };
  Object.defineProperty(el, 'firstElementChild', { get() { return this.children.find((c: any) => c.nodeType === 1) || null; }, configurable: true });
  Object.defineProperty(el, 'lastElementChild', { get() { for (let i = this.children.length - 1; i >= 0; i--) { if (this.children[i].nodeType === 1) return this.children[i]; } return null; }, configurable: true });
  return el;
}

function makeDoc(): any {
  const body = makeMockEl('body');
  body.isConnected = true;
  return {
    createElement: (tag: string) => makeMockEl(tag),
    createElementNS: (_ns: string, tag: string) => makeMockEl(tag),
    createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
    getElementById: () => null,
    body,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    hidden: false,
  };
}

/** Every observer the app armed, in creation order — V3 fires the sheet's. */
const observers: any[] = [];
class FakeMutationObserver {
  cb: () => void;
  disconnected = false;
  constructor(cb: () => void) { this.cb = cb; observers.push(this); }
  observe() {}
  disconnect() { this.disconnected = true; }
}

// --- DOM helpers --------------------------------------------------------------

function walkAll(node: any, acc: any[] = []): any[] {
  if (!node || typeof node !== 'object') return acc;
  acc.push(node);
  for (const c of node.children || []) walkAll(c, acc);
  return acc;
}

function textOf(node: any): string {
  if (!node || typeof node !== 'object') return '';
  if (node.nodeType === 3) return String(node.textContent || '');
  let out = '';
  for (const c of node.children || []) out += textOf(c);
  return out;
}

function findBy(node: any, pred: (el: any) => boolean): any {
  return walkAll(node).find((el) => el.nodeType === 1 && pred(el)) || null;
}

function bodyNodes(doc: any): any[] {
  return doc.body.children || [];
}

/** The floating toast layer's text (showNotice creates it on demand). */
function toastText(doc: any): string {
  const layer = findBy(doc.body, (el) => el.id === 'toast-layer');
  return layer ? textOf(layer) : '';
}

// --- Loader -------------------------------------------------------------------

function loadApp() {
  const stripped = APP_SRC
    .replace(/\nboot\(\);\s*$/, '\n')
    .replace(/async function createTask\s*\(/, 'async function __realCreateTask(');
  assert.notEqual(stripped.length, APP_SRC.length, 'the trailing boot() call was not found to strip');

  const storage = new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => (storage.has(k) ? (storage.get(k) as string) : null),
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
    get length() { return storage.size; },
    key: (i: number) => { const ks = Array.from(storage.keys()); return i < ks.length ? ks[i] : null; },
  };
  const createTaskCalls: any[] = [];
  const mockCreateTask = (args: any) => {
    createTaskCalls.push(args);
    return Promise.resolve({ task_id: 'mock-task' });
  };

  const factory = new Function(
    'document', 'window', 'localStorage', 'navigator', 'history', 'location',
    'fetch', 'getComputedStyle', 'WebSocket', 'Image',
    'Notification', 'URL', 'requestAnimationFrame', 'MediaRecorder', 'createTask',
    'indexedDB', 'MutationObserver', 'AudioContext', 'OfflineAudioContext',
    CORE_SRC + '\n' + stripped +
      '\n; return {' +
      ' state, readAnnDraft, writeAnnDraft, annAudioBlobs, createTask,' +
      ' openAnnotationSheet, openAnnotationReviewSheet, closeSheet, showNotice,' +
      ' annHasContent: (typeof annHasContent !== "undefined" ? annHasContent : null),' +
      ' annBareNames: (typeof annBareNames !== "undefined" ? annBareNames : null),' +
      ' getSheet: () => sheetEl' +
      ' };'
  );

  const doc = makeDoc();
  const app = factory(
    doc,
    { addEventListener: () => {}, removeEventListener: () => {} },
    localStorageStub,
    { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } },
    {}, {},
    () => Promise.resolve({ status: 200, ok: true }),
    () => ({ getPropertyValue: () => '' }),
    class {}, class {}, class {}, // WS, Image, Notification — the retired EventSource arg went too (ws-push cutover)
    class extends URL { static createObjectURL() { return 'blob:mock'; } static revokeObjectURL() {} },
    (_fn: any) => 0,
    class {}, // MediaRecorder — no recording asserts in this suite
    mockCreateTask as any,
    undefined, FakeMutationObserver, class {}, class {},
  );

  return { ...app, createTaskCalls, storage, doc };
}

function makeAnn(id: string, comment?: string) {
  return {
    id, taskId: 't1', mode: 'selection',
    quote: 'the answer sentence', before: '', after: '', blockIndex: 0,
    createdAt: 100, ...(comment ? { comment } : {}),
  };
}

// --- V1 -----------------------------------------------------------------------

describe('WP-A7 V1: Save is disabled until there is content', () => {
  it('empty comment + no recording keeps Save disabled and shows the hint; typing enables it', () => {
    const app = loadApp();
    const task = { task_id: 't1' };
    const ann = makeAnn('a1');
    app.writeAnnDraft('t1', [ann]);
    app.openAnnotationSheet(task, ann);

    const sheet = app.getSheet();
    assert.ok(sheet, 'the comment sheet must open');
    const save = findBy(sheet, (el) => el.getAttribute('aria-label') === 'Save comment');
    assert.ok(save, 'the Save control must exist');
    assert.equal(save.disabled, true, 'OD-2: Save is disabled with no comment and no recording');

    const hint = findBy(sheet, (el) => String(el.className).split(/\s+/).includes('ann-save-hint'));
    assert.ok(hint, 'a plain hint line must render with the disabled Save');
    assert.match(textOf(hint), /comment|record/i, 'the hint says what to add');

    const textarea = findBy(sheet, (el) => el.tagName === 'TEXTAREA');
    assert.ok(textarea, 'the comment field must exist');
    textarea.value = 'a real comment';
    for (const fn of textarea.listeners.input || []) fn();
    assert.equal(save.disabled, false, 'a typed comment enables Save');
    assert.equal(textOf(hint).trim(), '', 'the hint clears once there is content');
  });

  it('an existing saved comment opens with Save enabled', () => {
    const app = loadApp();
    const task = { task_id: 't1' };
    const ann = makeAnn('a2', 'already saved');
    app.writeAnnDraft('t1', [ann]);
    app.openAnnotationSheet(task, ann);
    const save = findBy(app.getSheet(), (el) => el.getAttribute('aria-label') === 'Save comment');
    assert.equal(save.disabled, false, 'a saved draft with a comment is valid at open');
  });
});

// --- V2 -----------------------------------------------------------------------

describe('WP-A7 V2: the review sheet refuses a bare annotation', () => {
  it('Send names the bare comment and calls no createTask', async () => {
    const app = loadApp();
    const task = { task_id: 't1', state: 'done' };
    const conv = {
      conversation_id: 'c1', state: 'done', latest_task_id: 't1', title: 'A thread',
      tasks: [task],
    };
    app.writeAnnDraft('t1', [makeAnn('a1')]); // no comment, no voice
    app.state.conversation = conv;

    await app.openAnnotationReviewSheet(conv);
    const sheet = app.getSheet();
    assert.ok(sheet, 'the review sheet must open');
    const send = findBy(sheet, (el) => el.getAttribute('aria-label') === 'Send comments');
    assert.ok(send, 'the Send control must exist');
    send.click();
    await delay(60);

    assert.equal(app.createTaskCalls.length, 0, 'OD-2: a bare annotation is never sent');
    assert.match(toastText(app.doc), /no comment or recording/i, 'the refusal says why');
    assert.match(toastText(app.doc), /Comment 1/, 'the refusal names which comment');
  });

  it('a commented annotation still sends normally', async () => {
    const app = loadApp();
    const task = { task_id: 't1', state: 'done' };
    const conv = {
      conversation_id: 'c1', state: 'done', latest_task_id: 't1', title: 'A thread',
      tasks: [task],
    };
    app.writeAnnDraft('t1', [makeAnn('a2', 'my note')]);
    app.state.conversation = conv;

    await app.openAnnotationReviewSheet(conv);
    const send = findBy(app.getSheet(), (el) => el.getAttribute('aria-label') === 'Send comments');
    send.click();
    await delay(80);
    assert.equal(app.createTaskCalls.length, 1, 'a valid annotation sends');
  });
});

// --- V3 -----------------------------------------------------------------------

describe('WP-A7 V3: a highlight closed without Save is not kept', () => {
  it('closing the comment sheet on an empty annotation removes its draft entry', () => {
    const app = loadApp();
    const task = { task_id: 't1' };
    const ann = makeAnn('a1');
    app.writeAnnDraft('t1', [ann]);
    app.openAnnotationSheet(task, ann);
    assert.equal(app.readAnnDraft('t1').length, 1, 'precondition: the draft exists while the sheet is open');

    app.closeSheet();
    const obs = observers[observers.length - 1];
    assert.ok(obs, 'the sheet arms a close observer');
    if (!obs.disconnected) obs.cb();

    assert.equal(app.readAnnDraft('t1').length, 0, 'OD-2: a bare highlight closed without Save leaves no draft');
  });
});
