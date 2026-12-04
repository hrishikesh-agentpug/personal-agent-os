/**
 * reply-sheet-steer.test.ts — WP-A7 R1 (OD-5: the reply composer decides steer
 * at SEND time, not at open time).
 *
 * R1 is the cross-conversation case the spec names: a reply composer opened
 * into an IDLE conversation, while a sibling turn starts the same conversation
 * running before Send. The send must carry 'auto' — the mode the routing brain
 * needs for a running conversation — not the undefined captured at open.
 *
 * R2 covers the voice take's sibling (openComposer + startTake/stopCapture →
 * the same sendComposer): the conversation resolved at open may have moved on
 * by the time the recording finalizes.
 *
 * Can-fail witness (pre-A7 app.js): both paths read the mode captured at open,
 * so a conversation that started running mid-compose sends without a steer.
 * The 2026-10-24 unified composer kept the contract verbatim:
 * `steer = composer.steerPicked ? composer.steer : replySteerMode(live)`.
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
    setSelectionRange() {},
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

class FakeMutationObserver {
  cb: () => void;
  disconnected = false;
  constructor(cb: () => void) { this.cb = cb; }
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

function findBy(node: any, pred: (el: any) => boolean): any {
  return walkAll(node).find((el) => el.nodeType === 1 && pred(el)) || null;
}

// --- Loader -------------------------------------------------------------------

/** A MediaRecorder stub that captures its listeners so a test can fire the
 *  recorder's 'stop' event — the real funnel into finalizeCapture. */
class MockMediaRecorder {
  listeners: Record<string, (() => void)[]> = {};
  mimeType = 'audio/webm';
  addEventListener(kind: string, fn: () => void) { (this.listeners[kind] ||= []).push(fn); }
  start() {}
  stop() { for (const fn of this.listeners.stop || []) fn(); }
}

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
      ' state, openComposer, closeSheet, closeComposer, createTask, stopCapture,' +
      ' getSheet: () => sheetEl' +
      ' };'
  );

  const doc = makeDoc();
  const app = factory(
    doc,
    { addEventListener: () => {}, removeEventListener: () => {} },
    localStorageStub,
    { mediaDevices: { getUserMedia: () => Promise.resolve({
      getTracks: () => [{ stop() {} }],
      getAudioTracks: () => [{ stop() {}, addEventListener() {} }],
    }) } },
    {}, {},
    () => Promise.resolve({ status: 200, ok: true }),
    () => ({ getPropertyValue: () => '' }),
    class {}, class {}, class {}, // WS, Image, Notification — the retired EventSource arg went too (ws-push cutover)
    class extends URL { static createObjectURL() { return 'blob:mock'; } static revokeObjectURL() {} },
    (_fn: any) => 0,
    MockMediaRecorder as any,
    mockCreateTask as any,
    undefined, FakeMutationObserver, class {}, class {},
  );

  return { ...app, createTaskCalls, storage, doc };
}

function idleConv(id = 'c1') {
  return {
    conversation_id: id, state: 'done', latest_task_id: 't-old', title: 'A quiet thread',
    tasks: [{ task_id: 't-old', state: 'done' }],
  };
}

function runningConv(id = 'c1') {
  return {
    conversation_id: id, state: 'running', latest_task_id: 't-new', title: 'A quiet thread',
    tasks: [
      { task_id: 't-old', state: 'done' },
      { task_id: 't-new', state: 'running' },
    ],
  };
}

/** Click the sheet's primary Send, whatever its steer label reads. */
function clickSend(app: any) {
  const send = findBy(app.getSheet(), (el) => /^Send( & (queue|redirect))?$/.test(el.getAttribute('aria-label') || ''));
  assert.ok(send, 'the sheet must render a Send control');
  send.click();
}

// --- R1 -----------------------------------------------------------------------

describe('WP-A7 R1: the reply composer sends the steer the conversation needs at SEND time', () => {
  it('a composer opened on an idle conversation sends steer=auto once a sibling turn starts it', async () => {
    const app = loadApp();
    const idle = idleConv('c1');
    app.state.conversation = idle;
    app.openComposer({ conv: idle, continuesTaskId: 't-old' });

    const sheet = app.getSheet();
    assert.ok(sheet, 'the reply composer must open');
    const textarea = findBy(sheet, (el) => el.tagName === 'TEXTAREA');
    assert.ok(textarea, 'the reply field must exist');
    textarea.value = 'one more thing';
    for (const fn of textarea.listeners.input || []) fn(); // syncField → Send enabled

    // The poll landed a running sibling between open and Send.
    app.state.conversation = runningConv('c1');
    clickSend(app);
    await delay(80);

    assert.equal(app.createTaskCalls.length, 1, 'the send rides createTask once');
    assert.equal(app.createTaskCalls[0].steer, 'auto',
      'OD-5: a conversation that started running mid-compose is steered, not sent bare');
  });

  it('the same composer into a still-terminal conversation sends no steer', async () => {
    const app = loadApp();
    const idle = idleConv('c2');
    app.state.conversation = idle;
    app.openComposer({ conv: idle, continuesTaskId: 't-old' });
    const textarea = findBy(app.getSheet(), (el) => el.tagName === 'TEXTAREA');
    textarea.value = 'plain follow-up';
    for (const fn of textarea.listeners.input || []) fn();
    clickSend(app);
    await delay(80);
    assert.equal(app.createTaskCalls.length, 1);
    assert.equal(app.createTaskCalls[0].steer, undefined, 'a terminal conversation takes no steer');
  });
});

// --- R2 -----------------------------------------------------------------------

describe('WP-A7 R2: the capture send resolves steer from the live conversation', () => {
  it('a recording started on an idle conversation steers when the sibling is running by send', async () => {
    const app = loadApp();
    const idle = idleConv('c3');
    // The voice reply path: openComposer already recording (record:true →
    // startTake → startCapture). The conversation was idle at open.
    app.state.conversation = idle;
    app.openComposer({ conv: idle, continuesTaskId: 't-old', record: true });
    await delay(60); // getUserMedia resolves; startCapture seeds the recorder
    const cap = app.state.capture;
    assert.ok(cap && cap.recorder, 'the take must be live');
    cap.startedAt = Date.now() - 2000; // a real take, not a mis-tap (< MIN_CAPTURE_MS drops it)
    for (const fn of cap.recorder.listeners.dataavailable || []) {
      fn({ data: new Blob(['take'], { type: 'audio/webm' }) });
    }
    // The poll landed a running sibling while the operator was recording.
    app.state.conversation = runningConv('c3');
    app.stopCapture(false); // operator stop → recorder 'stop' → finalize stages the take
    await delay(40);
    clickSend(app);
    await delay(80);
    assert.equal(app.createTaskCalls.length, 1);
    assert.equal(app.createTaskCalls[0].steer, 'auto',
      'OD-5: the composer send must re-resolve the conversation at SEND time');
  });
});
