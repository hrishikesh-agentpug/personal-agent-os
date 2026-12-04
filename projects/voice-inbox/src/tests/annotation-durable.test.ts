/**
 * annotation-durable.test.ts — WP-A7 OD-1 (durable annotation recordings).
 *
 * The IndexedDB layer is the inline `annIdb*` section of public/app.js (store
 * `blobs` in `vi-ann-audio`, keyed by annotation id). These tests drive the
 * REAL app.js whole (the annotation-capture.test.ts loader idiom) with a fake
 * IndexedDB whose data Map is the device: a second load with the same storage
 * + the same fake database is the reload, never a hand copy of the store.
 * APP_JS overrides the app.js path for mutation proofs.
 *
 * D1 reload survives, D2 a failing IndexedDB degrades to memory-only, D3
 * deletions (confirmed send / Remove / dropped empty highlight / 30-day sweep),
 * D4 a failed send keeps everything, D5 one overall hydrate deadline and
 * retry-after-failure, D6 M1: a not-yet-hydrated voice-only draft survives an
 * open/close.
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

// --- Fake MediaRecorder (annotation-capture.test.ts idiom) -------------------

const FakeMediaRecorder = class {
  state = 'inactive';
  chunks: any[] = [];
  ondataavailable: ((ev: any) => void) | null = null;
  onstop: ((ev: any) => void) | null = null;
  mimeType = 'audio/webm';
  stream: any;
  constructor(stream: any) { this.stream = stream; }
  start() { this.state = 'recording'; }
  stop() {
    const self = this;
    this.state = 'inactive';
    setTimeout(() => {
      const blob = new Blob(['fake-audio'], { type: 'audio/webm' });
      if (self.ondataavailable) self.ondataavailable({ data: blob });
      if (self.onstop) self.onstop({});
    }, 30);
  }
  addEventListener(type: string, fn: any) {
    if (type === 'dataavailable') this.ondataavailable = fn;
    if (type === 'stop') this.onstop = fn;
  }
  removeEventListener() {}
  requestData() {}
};

// --- Fake IndexedDB ----------------------------------------------------------

/** The store's data Map IS the device; the options break the paths named. */
function makeFakeIdb(fail?: { open?: boolean; put?: boolean; hangOpen?: boolean; throwGet?: boolean; getFailTimes?: number }) {
  const data = new Map<string, any>();
  let gets = 0;
  const settle = (req: any, ok: boolean) => {
    setTimeout(() => {
      try { if (ok) { if (req.onsuccess) req.onsuccess({ target: req }); } else if (req.onerror) req.onerror({ target: req }); } catch { /* test double */ }
    }, 0);
    return req;
  };
  const request = (value: any, ok = true) => settle(
    { result: value, onsuccess: null, onerror: null, onupgradeneeded: null }, ok);
  const db: any = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    transaction: () => {
      const tx: any = { oncomplete: null, onerror: null, onabort: null };
      const finish = (ok: boolean) => setTimeout(() => {
        try { if (ok) { if (tx.oncomplete) tx.oncomplete({}); } else if (tx.onerror) tx.onerror({}); } catch { /* test double */ }
      }, 1);
      tx.objectStore = () => ({
        put(v: any, k: string) {
          if (fail?.put) { finish(false); return request(null, false); }
          data.set(k, v); finish(true); return request(k);
        },
        get(k: string) {
          if (fail?.throwGet) throw new Error('get blocked');
          if (fail?.getFailTimes && gets++ < fail.getFailTimes) return request(null, false);
          return request(data.get(k));
        },
        delete(k: string) { data.delete(k); finish(true); return request(undefined); },
        getAllKeys() { return request(Array.from(data.keys())); },
      });
      return tx;
    },
  };
  return {
    data,
    db,
    opens: 0,
    open() {
      (this as any).opens += 1;
      if (fail?.hangOpen) return { result: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      if (fail?.open) return request(null, false);
      return settle({ result: db, onsuccess: null, onerror: null, onupgradeneeded: null }, true);
    },
  };
}

// --- Mock DOM (annotation-capture.test.ts idiom) -----------------------------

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
    src: '',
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

const observers: any[] = [];
class FakeMutationObserver {
  cb: () => void;
  disconnected = false;
  constructor(cb: () => void) { this.cb = cb; observers.push(this); }
  observe() {}
  disconnect() { this.disconnected = true; }
}

/** Decodes every blob as 1 s of 16 kHz mono PCM, so the REAL stitch encodes. */
class FakeAudioContext {
  decodeAudioData() {
    return Promise.resolve({
      sampleRate: 16000,
      numberOfChannels: 1,
      length: 16000,
      getChannelData: () => new Float32Array(16000),
    });
  }
}

// --- Loader ------------------------------------------------------------------

function loadApp(opts?: { indexedDB?: any; storage?: Map<string, string>; createTask?: (args: any) => Promise<any> }) {
  const stripped = APP_SRC
    .replace(/\nboot\(\);\s*$/, '\n')
    .replace(/async function createTask\s*\(/, 'async function __realCreateTask(');
  assert.notEqual(stripped.length, APP_SRC.length, 'the trailing boot() call was not found to strip');

  const createTaskCalls: any[] = [];
  const mockCreateTask = opts?.createTask || ((args: any) => {
    createTaskCalls.push(args);
    return Promise.resolve({ task_id: 'mock-task' });
  });
  const storage = opts?.storage || new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => (storage.has(k) ? (storage.get(k) as string) : null),
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
    get length() { return storage.size; },
    key: (i: number) => { const k = Array.from(storage.keys()); return i < k.length ? k[i] : null; },
  };

  const factory = new Function(
    'document', 'window', 'localStorage', 'navigator', 'history', 'location',
    'fetch', 'getComputedStyle', 'WebSocket', 'Image',
    'Notification', 'URL', 'requestAnimationFrame', 'MediaRecorder', 'createTask',
    'indexedDB', 'MutationObserver', 'AudioContext', 'OfflineAudioContext',
    CORE_SRC + '\n' + stripped +
      '\n; return {' +
      ' state, readAnnDraft, writeAnnDraft, annAudioBlobs,' +
      ' annStartRecording, annStopRecording, annSaveComment, submitAnnotationReply,' +
      ' openAnnotationSheet, openAnnotationReviewSheet, closeSheet,' +
      ' sweepAnnDrafts, annReapOrphanRecordings, annIsEmptyDraft, annHydrateConversation: (typeof annHydrateConversation !== "undefined" ? annHydrateConversation : null),' +
      ' annBareNames: (typeof annBareNames !== "undefined" ? annBareNames : null),' +
      ' annHasContent: (typeof annHasContent !== "undefined" ? annHasContent : null),' +
      ' createTask, getSheet: () => sheetEl' +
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
    FakeMediaRecorder,
    mockCreateTask as any,
    opts?.indexedDB === undefined ? undefined : opts.indexedDB,
    FakeMutationObserver,
    FakeAudioContext,
    class {},
  );

  return { ...app, createTaskCalls, storage, doc };
}

function makeAnn(id: string) {
  return {
    id, taskId: 't1', mode: 'selection',
    quote: 'test quote', before: '', after: '', blockIndex: 0, createdAt: Date.now(),
  };
}

// --- D1 ----------------------------------------------------------------------

describe('WP-A7 D1: durable recordings survive a reload', () => {
  it('a recorded blob is persisted, a reloaded app hydrates it and the send stitches it', async () => {
    const idb = makeFakeIdb();
    const storage = new Map<string, string>();
    const app1 = loadApp({ indexedDB: idb, storage });
    const ann = makeAnn('a1');
    app1.writeAnnDraft('t1', [ann]);

    const recBtn = makeMockEl('button');
    const recStatus = makeMockEl('span');
    app1.annStartRecording(recBtn, recStatus, ann);
    await delay(60);
    await app1.annStopRecording();
    await delay(40);

    assert.ok(app1.annAudioBlobs.has('a1'), 'precondition: the recorder lands the blob in page memory');
    assert.ok(idb.data.has('a1'), 'WP-A7 OD-1: the stop listener must persist the recording in IndexedDB');

    // The reload: a new page over the same device storage + the same database.
    const app2 = loadApp({ indexedDB: idb, storage });
    assert.equal(app2.annAudioBlobs.has('a1'), false, 'a fresh page starts with no page-memory blobs');
    assert.equal(app2.readAnnDraft('t1')[0].voiceSecs >= 1, true, 'the draft keeps its voiceSecs');

    const conv = {
      conversation_id: 'c1', state: 'running', latest_task_id: 't1',
      tasks: [{ task_id: 't1', state: 'done' }],
    };
    app2.state.conversation = conv;
    assert.equal(typeof app2.annHydrateConversation, 'function',
      'WP-A7 OD-1: the app must hydrate recordings lazily on conversation open');
    await app2.annHydrateConversation(conv);
    assert.ok(app2.annAudioBlobs.has('a1'), 'the reloaded app re-reads the recording from IndexedDB');

    await app2.submitAnnotationReply(conv);
    assert.equal(app2.createTaskCalls.length, 1, 'the send rides createTask once');
    const sent = app2.createTaskCalls[0].blob;
    assert.ok(sent && typeof sent.arrayBuffer === 'function', 'createTask must receive the stitched recording');
    assert.equal(sent.type, 'audio/wav', 'the stitched audio is sent as a WAV');
    assert.ok(sent.size > 44, 'the stitched WAV carries audio beyond its header');
  });
});

// --- D2 ----------------------------------------------------------------------

describe('WP-A7 D2: a failing IndexedDB degrades to memory-only', () => {
  it('a throwing open() leaves Save working: voiceSecs + the blob land, nothing throws', async () => {
    const broken = { open() { throw new Error('indexedDB denied'); } };
    const app = loadApp({ indexedDB: broken });
    const task = { task_id: 't1' };
    const ann = makeAnn('a2');
    app.writeAnnDraft('t1', [ann]);

    const recBtn = makeMockEl('button');
    const recStatus = makeMockEl('span');
    app.annStartRecording(recBtn, recStatus, ann);
    await delay(60);
    await app.annStopRecording();
    await delay(20);

    await app.annSaveComment(task, ann, '');
    await delay(20);

    const saved = app.readAnnDraft('t1').find((a: any) => a.id === 'a2') as any;
    assert.ok(saved && saved.voiceSecs >= 1, 'Save must still keep the recording when storage is unavailable');
    assert.ok(app.annAudioBlobs.has('a2'), 'the blob stays in page memory');

    const conv = { conversation_id: 'c2', state: 'done', tasks: [{ task_id: 't1' }] };
    const n = await app.annHydrateConversation(conv);
    assert.equal(n, 0, 'hydration answers empty instead of throwing when storage is unavailable');
  });

  it('a failing put() does not stop the recording from being saved', async () => {
    const idb = makeFakeIdb({ put: true });
    const app = loadApp({ indexedDB: idb });
    const task = { task_id: 't1' };
    const ann = makeAnn('a3');
    app.writeAnnDraft('t1', [ann]);

    app.annStartRecording(makeMockEl('button'), makeMockEl('span'), ann);
    await delay(60);
    await app.annSaveComment(task, ann, '');
    await delay(30);

    const saved = app.readAnnDraft('t1').find((a: any) => a.id === 'a3') as any;
    assert.ok(saved && saved.voiceSecs >= 1, 'a rejected put must never fail the Save');
    assert.equal(idb.data.has('a3'), false, 'the failed write stored nothing');
  });
});

// --- helpers for D3-D6 --------------------------------------------------------

function walkAll(node: any, acc: any[] = []): any[] {
  if (!node || typeof node !== 'object') return acc;
  acc.push(node);
  for (const c of node.children || []) walkAll(c, acc);
  return acc;
}
function findBy(node: any, pred: (el: any) => boolean): any {
  return walkAll(node).find((el) => el.nodeType === 1 && pred(el)) || null;
}

/** Page 1: record an annotation's voice note so the blob lands in memory AND the fake device. */
async function recordOn(app: any, id: string, createdAt = Date.now()) {
  const ann = { ...makeAnn(id), createdAt };
  app.writeAnnDraft('t1', [...(app.readAnnDraft('t1') || []), ann]);
  app.annStartRecording(makeMockEl('button'), makeMockEl('span'), ann);
  await delay(60);
  await app.annStopRecording();
  await delay(40);
  return ann;
}

const CONV = { conversation_id: 'c1', state: 'done', latest_task_id: 't1', tasks: [{ task_id: 't1', state: 'done' }] };

/** The open sheet is gone: fire the cleanup observer the sheet armed, like the DOM would. */
async function closeAndSettle(app: any) {
  app.closeSheet();
  const obs = observers[observers.length - 1];
  if (obs && !obs.disconnected) obs.cb();
  await delay(80);
}

// --- D3: deletions ------------------------------------------------------------

describe('WP-A7 D3: the durable copy is deleted when its annotation leaves', () => {
  it('a confirmed send deletes the stored recording with the draft', async () => {
    const idb = makeFakeIdb();
    const app = loadApp({ indexedDB: idb });
    await recordOn(app, 'a1');
    assert.ok(idb.data.has('a1'), 'precondition: the recording is stored');
    app.state.conversation = CONV;
    await app.submitAnnotationReply(CONV);
    await delay(40);
    assert.equal(app.createTaskCalls.length, 1, 'the send went out');
    assert.equal(idb.data.has('a1'), false, 'a confirmed send removes the stored recording');
    assert.equal(app.readAnnDraft('t1').length, 0);
  });

  it('Remove in the comment sheet deletes the stored recording', async () => {
    const idb = makeFakeIdb();
    const app = loadApp({ indexedDB: idb });
    const ann = await recordOn(app, 'a2');
    app.openAnnotationSheet({ task_id: 't1' }, ann);
    const remove = findBy(app.getSheet(), (el) => el.getAttribute('aria-label') === 'Remove this comment');
    assert.ok(remove, 'the Remove control exists');
    remove.click();
    await delay(80);
    assert.equal(app.readAnnDraft('t1').length, 0, 'the draft is gone');
    assert.equal(idb.data.has('a2'), false, 'Remove deletes the stored recording');
  });

  it('a highlight closed with no comment and no voice is dropped, row included', async () => {
    const idb = makeFakeIdb();
    idb.data.set('a3', new Blob(['stale'], { type: 'audio/webm' })); // a leftover row under the same id
    const app = loadApp({ indexedDB: idb });
    const ann = { ...makeAnn('a3') };
    app.writeAnnDraft('t1', [ann]);
    app.openAnnotationSheet({ task_id: 't1' }, ann);
    await closeAndSettle(app);
    assert.equal(app.readAnnDraft('t1').length, 0, 'an empty highlight is not kept');
    assert.equal(idb.data.has('a3'), false, 'its stored row goes with it');
  });

  it('the boot reaper deletes stored recordings whose drafts the 30-day sweep removed', async () => {
    const idb = makeFakeIdb();
    const app = loadApp({ indexedDB: idb });
    await recordOn(app, 'a4', 1); // createdAt long past the TTL
    app.writeAnnDraft('t2', [{ ...makeAnn('a5'), taskId: 't2', createdAt: Date.now(), comment: 'fresh' }]);
    idb.data.set('a5', new Blob(['keep'], { type: 'audio/webm' }));
    idb.data.set('orph', new Blob(['orphan'], { type: 'audio/webm' })); // no draft ever owned it
    assert.ok(idb.data.has('a4'), 'precondition: the old recording is stored');
    app.sweepAnnDrafts();
    app.annAudioBlobs.delete('a4'); // a fresh page holds no memory blobs
    const n = await app.annReapOrphanRecordings();
    await delay(80);
    assert.equal(idb.data.has('a4'), false, 'the swept draft recording is deleted');
    assert.equal(idb.data.has('orph'), false, 'an ownerless recording is deleted');
    assert.equal(idb.data.has('a5'), true, 'a surviving draft keeps its recording');
    assert.equal(n, 2);
    // Boot runs it right after the sweep.
    assert.match(APP_SRC, /sweepAnnDrafts\(\);\s*\}\s*annReapOrphanRecordings\(\);/, 'boot reaps after the sweep');
  });

  it('an unreadable draft store reaps nothing', async () => {
    const idb = makeFakeIdb();
    const app = loadApp({ indexedDB: idb });
    await recordOn(app, 'a7');
    app.storage.set('vi.annotate.tX', '{not json'); // a malformed draft key
    assert.equal(await app.annReapOrphanRecordings(), 0);
    assert.ok(idb.data.has('a7'), 'nothing deleted when the drafts cannot be read cleanly');
  });
});

// --- D4: a failed send keeps everything --------------------------------------

describe('WP-A7 D4: a failed send keeps the draft, the blob and the stored copy', () => {
  it('createTask rejecting leaves memory, draft and IndexedDB untouched', async () => {
    const idb = makeFakeIdb();
    const app = loadApp({ indexedDB: idb, createTask: () => Promise.reject(Object.assign(new Error('boom'), { status: 500 })) });
    await recordOn(app, 'a6');
    app.state.conversation = CONV;
    await app.submitAnnotationReply(CONV);
    await delay(40);
    assert.equal(app.readAnnDraft('t1').length, 1, 'the draft stays');
    assert.ok(app.annAudioBlobs.has('a6'), 'the page-memory blob stays');
    assert.ok(idb.data.has('a6'), 'the stored recording stays');
  });
});

// --- D5: one overall deadline, retry after failure ----------------------------

describe('WP-A7 D5: hydration is bounded and retries after a failure', () => {
  it('a hung IndexedDB ends hydration at ONE overall deadline, not one per recording', async () => {
    const good = makeFakeIdb();
    const page1 = loadApp({ indexedDB: good });
    for (const id of ['h1', 'h2', 'h3']) await recordOn(page1, id);
    const page2 = loadApp({ indexedDB: makeFakeIdb({ hangOpen: true }), storage: page1.storage });
    const t0 = Date.now();
    const n = await page2.annHydrateConversation(CONV);
    const took = Date.now() - t0;
    assert.equal(n, 0, 'nothing hydrated from a hung store');
    assert.ok(took < 6000, `three voice annotations must share one ~4 s deadline (took ${took} ms)`);
    // Not bare while the store is merely unavailable: the user decides.
    assert.deepEqual(page2.annBareNames(page2.readAnnDraft('t1')), [], 'an unhydrated voice annotation is not bare');
  });

  it('the review-sheet Send path pays the hung-store deadline ONCE, not once per hydrate pass', async () => {
    const page1 = loadApp({ indexedDB: makeFakeIdb() });
    await recordOn(page1, 'v1');
    const page2 = loadApp({ indexedDB: makeFakeIdb({ hangOpen: true }), storage: page1.storage });
    page2.state.conversation = CONV;
    await page2.openAnnotationReviewSheet(CONV);
    const send = findBy(page2.getSheet(), (el) => el.getAttribute('aria-label') === 'Send comments');
    assert.ok(send, 'the review sheet Send exists');
    const t0 = Date.now();
    send.click();
    for (let i = 0; i < 120 && page2.createTaskCalls.length === 0; i++) await delay(100);
    const took = Date.now() - t0;
    assert.equal(page2.createTaskCalls.length, 1, 'the send still goes out with a hung store');
    assert.ok(took < 5000, `review Send + submit share one deadline (took ${took} ms)`);
  });

  it('a throwing get() answers 0, never throws, and marks nothing lost', async () => {
    const page1 = loadApp({ indexedDB: makeFakeIdb() });
    await recordOn(page1, 'g1');
    const page2 = loadApp({ indexedDB: makeFakeIdb({ throwGet: true }), storage: page1.storage });
    assert.equal(await page2.annHydrateConversation(CONV), 0);
    assert.deepEqual(page2.annBareNames(page2.readAnnDraft('t1')), [], 'still not bare');
  });

  it('a transient read failure is retried on the next open and then hydrates', async () => {
    const idb = makeFakeIdb({ getFailTimes: 1 });
    const page1 = loadApp({ indexedDB: idb });
    await recordOn(page1, 'r1');
    const page2 = loadApp({ indexedDB: idb, storage: page1.storage });
    assert.equal(await page2.annHydrateConversation(CONV), 0, 'the first read fails');
    assert.equal(page2.annAudioBlobs.has('r1'), false);
    assert.equal(await page2.annHydrateConversation(CONV), 1, 'the next open retries and gets it');
    assert.ok(page2.annAudioBlobs.has('r1'));
  });

  it('a successful read that finds no row marks the recording lost: it is then bare without a comment', async () => {
    const idb = makeFakeIdb();
    const page1 = loadApp({ indexedDB: idb });
    await recordOn(page1, 'l1');
    idb.data.delete('l1'); // evicted
    const page2 = loadApp({ indexedDB: idb, storage: page1.storage });
    await page2.annHydrateConversation(CONV);
    assert.equal(page2.annBareNames(page2.readAnnDraft('t1')).length, 1, 'a proven-lost recording with no comment is refused');
  });
});

// --- D6: M1 regression --------------------------------------------------------

describe('WP-A7 D6 (M1): a voice-only draft that is not hydrated survives an open/close', () => {
  it('open + close on a reloaded voice-only draft keeps the draft and the stored recording', async () => {
    const idb = makeFakeIdb();
    const page1 = loadApp({ indexedDB: idb });
    await recordOn(page1, 'm1');
    const page2 = loadApp({ indexedDB: idb, storage: page1.storage });
    const draft = page2.readAnnDraft('t1')[0];
    page2.openAnnotationSheet({ task_id: 't1' }, draft);
    await closeAndSettle(page2); // closed immediately: the blob may not have hydrated yet
    assert.equal(page2.readAnnDraft('t1').length, 1, 'the voice draft is kept');
    assert.ok(idb.data.has('m1'), 'its stored recording is kept');
  });

  it('the same with a store that fails every read', async () => {
    const idb = makeFakeIdb();
    const page1 = loadApp({ indexedDB: idb });
    await recordOn(page1, 'm2');
    const page2 = loadApp({ indexedDB: makeFakeIdb({ throwGet: true }), storage: page1.storage });
    const draft = page2.readAnnDraft('t1')[0];
    page2.openAnnotationSheet({ task_id: 't1' }, draft);
    await closeAndSettle(page2);
    assert.equal(page2.readAnnDraft('t1').length, 1, 'a failing store never costs the draft');
    assert.ok(idb.data.has('m2'), 'and the original device copy is untouched');
  });
});

// --- D7: a dead connection is not memoized -------------------------------------

describe('WP-A7 D7: a closed or version-changed connection reopens', () => {
  it('after onclose the next call opens a new connection and still stores', async () => {
    const idb = makeFakeIdb();
    const app = loadApp({ indexedDB: idb });
    await recordOn(app, 'c1');
    assert.equal(idb.opens, 1, 'one open so far');
    assert.equal(typeof idb.db.onclose, 'function', 'the connection watches for close');
    idb.db.onclose();
    await recordOn(app, 'c2');
    assert.equal(idb.opens, 2, 'the next call reopened');
    assert.ok(idb.data.has('c2'));
  });

  it('onversionchange closes and drops the connection', async () => {
    const idb = makeFakeIdb();
    let closed = 0;
    idb.db.close = () => { closed += 1; };
    const app = loadApp({ indexedDB: idb });
    await recordOn(app, 'c3');
    assert.equal(typeof idb.db.onversionchange, 'function');
    idb.db.onversionchange();
    assert.equal(closed, 1, 'the stale connection is closed');
    await recordOn(app, 'c4');
    assert.equal(idb.opens, 2, 'reopened after the version change');
  });
});
