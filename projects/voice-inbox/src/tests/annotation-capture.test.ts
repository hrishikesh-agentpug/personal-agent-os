/**
 * annotation-capture.test.ts — WP-A1 AC1-AC4.
 *
 * Tests the annotation recording → save → send flow using the real app.js
 * loaded whole (the worklog-steps.test.ts whole-file loader idiom) with a
 * fake MediaRecorder whose stop() fires dataavailable + stop after
 * setTimeout(30). The createTask parameter shadows the real declaration
 * so AC3/AC4 can observe the args submitAnnotationReply sends.
 *
 * Can-fail witnesses (run against unmodified app.js, per wp-a1.md):
 *   AC1: annSaveComment does not exist → draft voiceSecs stays undefined.
 *   AC3: submitAnnotationReply uses replySteerMode(conv) not replySteerMode(live)
 *        → steer arrives undefined instead of 'auto'.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, '..', '..');
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const CORE_SRC = readFileSync(join(PKG_ROOT, 'public', 'annotate-core.js'), 'utf8');

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- Fake MediaRecorder -------------------------------------------------------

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

// --- Mock DOM (whole-file loader: h(), showNotice, closeSheet, …) ------------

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

// --- Loader (whole-file idiom from worklog-steps.test.ts) -------------------

function loadApp(opts?: { createTask?: (args: any) => Promise<any>; navigator?: any; mediaRecorder?: any }) {
  const stripped = APP_SRC
    .replace(/\nboot\(\);\s*$/, '\n')
    .replace(/async function createTask\s*\(/, 'async function __realCreateTask(');
  assert.notEqual(stripped.length, APP_SRC.length, 'the trailing boot() call was not found to strip');

  const createTaskCalls: any[] = [];
  const mockCreateTask = opts?.createTask || ((args: any) => {
    createTaskCalls.push(args);
    return Promise.resolve({ task_id: 'mock-task' });
  });

  const storage = new Map<string, string>();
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
    CORE_SRC + '\n' + stripped +
      '\n; return {' +
      ' annAudioBlobs, state, readAnnDraft, writeAnnDraft, sweepAnnDrafts, normalizeAnnText,' +
      ' annStartRecording, annStopRecording, submitAnnotationReply, annSendSet,' +
      ' openAnnotationSheet, annRec: () => annRec, sheetEl: () => sheetEl,' +
      ' annRefreshConversation, replySteerMode, buildAnnotationReplyText,' +
      ' stitchAnnotationsToWav, estimateWavBytes, annCoreReady,' +
      ' annLostVoiceNotice, annConvNotice, closeSheet, showNotice,' +
       ' createTask,' +
       ' annSaveComment: (typeof annSaveComment !== "undefined" ? annSaveComment : null),' +
       ' annPatchDraftVoice: (typeof annPatchDraftVoice !== "undefined" ? annPatchDraftVoice : null)' +
       ' };'
  );

  const doc = makeDoc();
  const app = factory(
    doc,
    { addEventListener: () => {}, removeEventListener: () => {} },
    localStorageStub,
    opts?.navigator || { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } },
    {}, {},
    () => Promise.resolve({ status: 200, ok: true }),
    () => ({ getPropertyValue: () => '' }),
    class {}, class {}, class {}, // WS, Image, Notification — the retired EventSource arg went too (ws-push cutover)
    class extends URL { static createObjectURL() { return 'blob:mock'; } static revokeObjectURL() {} },
    (_fn: any) => 0,
    opts?.mediaRecorder || FakeMediaRecorder,
    mockCreateTask as any
  );

  return { ...app, createTaskCalls, storage, doc };
}

// --- AC1: Save while recording sets voiceSecs ---------------------------------

describe('WP-A1 AC1: Save while recording', () => {
  it('annSaveComment awaits annStopRecording; after resolve the draft has voiceSecs >= 1 and the blob is in annAudioBlobs', async () => {
    const app = loadApp();
    const task = { task_id: 't1' };
    const ann = {
      id: 'a1', taskId: 't1', mode: 'selection',
      quote: 'test quote', before: '', after: '', blockIndex: 0, createdAt: Date.now(),
    };
    app.writeAnnDraft('t1', [ann]);

    const recBtn = makeMockEl('button');
    const recStatus = makeMockEl('span');
    app.annStartRecording(recBtn, recStatus, ann);
    await delay(50);

    if (typeof app.annSaveComment === 'function') {
      await app.annSaveComment(task, ann, 'my comment');
      await delay(50);
    }

    const draft = app.readAnnDraft('t1');
    const saved = draft.find((a: any) => a.id === 'a1') as any;
    const draftVoiceSecs = saved?.voiceSecs;
    assert.ok(
      draftVoiceSecs >= 1,
      `draft voiceSecs should be >= 1 after Save while recording, got ${draftVoiceSecs}`
    );
    assert.ok(app.annAudioBlobs.has('a1'), 'the recorded blob should be stored in annAudioBlobs');
  });
});

// --- AC2: Remove while recording ----------------------------------------------

describe('WP-A1 AC2: Remove while recording', () => {
  it('annStopRecording awaits the stop listener; blob and voiceSecs are set before cleanup, gone after', async () => {
    const app = loadApp();
    const task = { task_id: 't1' };
    const ann = {
      id: 'a2', taskId: 't1', mode: 'selection',
      quote: 'test quote', before: '', after: '', blockIndex: 0, createdAt: Date.now(),
    };
    app.writeAnnDraft('t1', [ann]);

    const recBtn = makeMockEl('button');
    const recStatus = makeMockEl('span');
    app.annStartRecording(recBtn, recStatus, ann);
    await delay(50); // getUserMedia resolves asynchronously; the recorder must be live

    // The Remove handler does `await annStopRecording()` before cleanup.
    await app.annStopRecording();

    assert.ok(app.annAudioBlobs.has('a2'), 'blob should be set after the stop listener fires');
    const savedAfterStop = app.readAnnDraft('t1').find((a: any) => a.id === 'a2') as any;
    assert.ok(savedAfterStop.voiceSecs >= 1,
      `the stop listener must own voiceSecs, got ${savedAfterStop.voiceSecs}`);

    // Simulate Remove's cleanup (after the awaited stop).
    app.annAudioBlobs.delete('a2');
    app.writeAnnDraft('t1', app.readAnnDraft('t1').filter((a: any) => a.id !== 'a2'));

    assert.equal(app.annAudioBlobs.has('a2'), false, 'blob must not return after cleanup');
    const saved = app.readAnnDraft('t1').find((a: any) => a.id === 'a2') as any;
    assert.equal(saved, undefined, 'draft entry must be gone after Remove');
  });
});

// --- AC3: submitAnnotationReply uses live conversation for steer --------------

describe('WP-A1 AC3: submitAnnotationReply uses live conversation for steer', () => {
  it('steer = replySteerMode(live); continuesTaskId = live.latest_task_id — not the captured conv', async () => {
    const app = loadApp();
    const liveConv = {
      conversation_id: 'conv1', state: 'running',
      latest_task_id: 'task-live', tasks: [{ task_id: 't1' }],
    };
    const staleConv = {
      conversation_id: 'conv1', state: 'done',
      latest_task_id: 'task-old', tasks: [{ task_id: 't1' }],
    };
    const ann = {
      id: 'a3', taskId: 't1', mode: 'selection',
      quote: 'q', comment: 'c', before: '', after: '', blockIndex: 0, createdAt: 100,
    };
    app.writeAnnDraft('t1', [ann]);
    app.state.conversation = liveConv;

    await app.submitAnnotationReply(staleConv);

    assert.equal(app.createTaskCalls.length, 1, 'createTask should be called once');
    assert.equal(
      app.createTaskCalls[0].steer, 'auto',
      `steer should be "auto" from the live conversation, got ${app.createTaskCalls[0].steer}`
    );
    assert.equal(
      app.createTaskCalls[0].continuesTaskId, 'task-live',
      `continuesTaskId should come from the live conversation, got ${app.createTaskCalls[0].continuesTaskId}`
    );
  });
});

// --- AC4: no live conversation → captured conv steer --------------------------

describe('WP-A1 AC4: no live conversation → captured conv steer', () => {
  it('state.conversation null → steer undefined, continuesTaskId from conv', async () => {
    const app = loadApp();
    const terminalConv = {
      conversation_id: 'conv1', state: 'done',
      latest_task_id: 'task-old', tasks: [{ task_id: 't1' }],
    };
    const ann = {
      id: 'a4', taskId: 't1', mode: 'selection',
      quote: 'q', comment: 'c', before: '', after: '', blockIndex: 0, createdAt: 100,
    };
    app.writeAnnDraft('t1', [ann]);
    app.state.conversation = null;

    await app.submitAnnotationReply(terminalConv);

    assert.equal(app.createTaskCalls.length, 1, 'createTask should be called once');
    assert.equal(app.createTaskCalls[0].steer, undefined, 'no live conv → steer undefined');
    assert.equal(
      app.createTaskCalls[0].continuesTaskId, 'task-old',
      `continuesTaskId should come from the captured conv, got ${app.createTaskCalls[0].continuesTaskId}`
    );
  });
});

// --- vi-40b2d3090932: one microphone per tap sequence on the comment recorder --
// The to-do, Notes and form record buttons had two holes (a quick double-tap
// opened the microphone twice; a take that could not start left it open) and
// this sheet's own recorder had the same two. Can-fail witnesses, run against
// app.js without the guard: G1 asks for the microphone twice and G2 leaves the
// opened microphone on. G3 passes on both; its witness is a copy without the
// line that releases the button after an attempt (the next tap is then ignored).

describe('annotation recorder: a quick double-tap and a take that cannot start', () => {
  /** The real app with a microphone that waits to be opened and counts its requests. */
  function loadRecorder(opts: { failConstruct?: boolean; failStart?: boolean } = {}) {
    const gum = { calls: 0, recorders: 0, pending: [] as Array<(stream: any) => void> };
    const tracks: Array<{ stops: number }> = [];
    class Rec extends FakeMediaRecorder {
      constructor(stream: any) {
        if (opts.failConstruct) throw new Error('NotSupportedError: no recorder for this stream');
        super(stream);
        gum.recorders += 1;
      }
      start() {
        if (opts.failStart) throw new Error('InvalidStateError: cannot start');
        super.start();
      }
    }
    const navigator = { mediaDevices: { getUserMedia: () => { gum.calls += 1; return new Promise((resolve) => gum.pending.push(resolve)); } } };
    const app = loadApp({ navigator, mediaRecorder: Rec });
    /** Let every pending microphone request succeed. */
    const open = () => gum.pending.splice(0).forEach((resolve) => {
      const track: { stops: number; stop(): void } = {
        stops: 0,
        stop() { track.stops += 1; },
      };
      tracks.push(track);
      resolve({ getTracks: () => [track] });
    });
    return {
      app, gum, tracks, open, button: makeMockEl('button'), status: makeMockEl('span'),
      ann: { id: 'ann-g1', taskId: 'task-g', quote: 'a line of the answer' },
    };
  }

  it('G1: a second tap while the microphone is still opening starts no second recorder', async () => {
    const w = loadRecorder();
    const first = w.app.annStartRecording(w.button, w.status, w.ann);
    const second = w.app.annStartRecording(w.button, w.status, w.ann); // lands before the microphone opened
    assert.equal(w.gum.calls, 1, 'the microphone is asked once');
    assert.equal(second, undefined, 'the second tap is ignored');
    w.open();
    await first;
    assert.equal(w.gum.recorders, 1, 'so one recorder runs');
    assert.equal(w.tracks[0].stops, 0, 'and it keeps its microphone');
    await w.app.annStopRecording();
    assert.equal(w.tracks[0].stops, 1, 'the stop releases it, once');
  });

  it('G2: a take that cannot start releases the microphone it opened, and the button works again', async () => {
    // No recorder can be built for the stream the microphone gave.
    const noRecorder = loadRecorder({ failConstruct: true });
    const first = noRecorder.app.annStartRecording(noRecorder.button, noRecorder.status, noRecorder.ann);
    noRecorder.open();
    await first;
    assert.equal(noRecorder.tracks.length, 1, 'the microphone was opened');
    assert.equal(noRecorder.tracks[0].stops, 1, 'and released again when no recorder could be built');
    assert.equal(noRecorder.status.textContent, 'Microphone unavailable.', 'and the sheet says so');
    // The recorder is built but will not start: the next tap still works.
    const noStart = loadRecorder({ failStart: true });
    const second = noStart.app.annStartRecording(noStart.button, noStart.status, noStart.ann);
    noStart.open();
    await second;
    assert.equal(noStart.gum.recorders, 1, 'the recorder was built');
    assert.equal(noStart.tracks[0].stops, 1, 'and the microphone is released when the take could not start');
    assert.equal(noStart.status.textContent, 'Microphone unavailable.');
    const again = noStart.app.annStartRecording(noStart.button, noStart.status, noStart.ann);
    assert.equal(typeof again?.then, 'function', 'a later tap is not ignored: the button was released');
    noStart.open();
    await again;
    assert.equal(noStart.gum.recorders, 2, 'and a take runs');
    await noStart.app.annStopRecording();
    assert.equal(noStart.tracks[1].stops, 1, 'which stops as before');
  });

  it('G3: after a take ends, the next tap starts a new take', async () => {
    const w = loadRecorder();
    const first = w.app.annStartRecording(w.button, w.status, w.ann);
    w.open();
    await first;
    await w.app.annStopRecording();
    const again = w.app.annStartRecording(w.button, w.status, w.ann);
    assert.equal(typeof again?.then, 'function', 'the button is not left dead after a take');
    w.open();
    await again;
    assert.equal(w.gum.calls, 2, 'the microphone is asked again');
    assert.equal(w.gum.recorders, 2, 'and a second recorder runs');
    await w.app.annStopRecording();
    assert.equal(w.tracks[1].stops, 1, 'which stops as before');
  });

  // --- vi-aa26c4edd292: the sheet is gone before the microphone answers -----------
  // The microphone takes a moment to open. If the comment sheet is closed, saved,
  // removed or replaced in that moment, the take that arrives has nobody waiting
  // for it. On app.js without the guard it starts anyway and the microphone stays
  // open with no sheet on screen. Can-fail witnesses, run against app.js without
  // the guard: H1 and H2 both build a recorder and keep the microphone. H3 passes
  // on both; its witness is a copy whose guard refuses every take.

  describe('the sheet goes while the microphone is opening', () => {
    /** The real comment sheet, opened by the app's own openAnnotationSheet on the
     *  whole-app sandbox. The sheet observer is stubbed: Node has no MutationObserver. */
    function openSheet(app: any, ann: any) {
      const real = (globalThis as any).MutationObserver;
      (globalThis as any).MutationObserver = class { observe() {} disconnect() {} };
      try { app.openAnnotationSheet({ task_id: ann.taskId }, ann); } finally { (globalThis as any).MutationObserver = real; }
    }

    /** The open sheet's record button, found by its accessible name. */
    function recordButton(app: any): any {
      const find = (el: any): any => {
        if (!el || el.nodeType !== 1) return null;
        if (el.attrs && el.attrs['aria-label'] === 'Record a voice comment') return el;
        for (const child of el.children || []) { const hit = find(child); if (hit) return hit; }
        return null;
      };
      return find(app.sheetEl());
    }

    const tap = (el: any) => el.listeners.click.forEach((fn: any) => fn());

    it('H1: a sheet closed while the microphone is opening gets no take, and the microphone is released', async () => {
      const w = loadRecorder();
      openSheet(w.app, w.ann);
      assert.ok(recordButton(w.app), 'the sheet has a record button');
      tap(recordButton(w.app)); // one tap: the microphone is asked
      assert.equal(w.gum.calls, 1, 'the microphone is asked once');
      w.app.closeSheet(); // the sheet goes before the microphone answers (Escape, back)
      assert.equal(w.app.sheetEl(), null, 'the sheet is gone');
      w.open(); // the microphone answers now
      await delay(50);
      assert.equal(w.gum.recorders, 0, 'no recorder is built for a sheet that is gone');
      assert.equal(w.tracks[0].stops, 1, 'the microphone is released at once');
      assert.equal(w.app.annRec(), null, 'no take is left live');
    });

    it('H2: a sheet replaced by another while the microphone is opening gets no take either', async () => {
      const w = loadRecorder();
      openSheet(w.app, w.ann);
      tap(recordButton(w.app));
      const other = { id: 'ann-h2', taskId: 'task-g', quote: 'another line of the answer' };
      openSheet(w.app, other); // the first sheet is replaced before the microphone answers
      assert.notEqual(w.app.sheetEl(), null, 'a sheet is on screen');
      w.open();
      await delay(50);
      assert.equal(w.gum.recorders, 0, 'no recorder is built for the sheet that was replaced');
      assert.equal(w.tracks[0].stops, 1, 'the microphone is released at once');
      assert.equal(w.app.annRec(), null, 'no take is left live behind the new sheet');
    });

    it('H3: a sheet that stays open gets its take, and the stop ends it as before', async () => {
      const w = loadRecorder();
      openSheet(w.app, w.ann);
      const button = recordButton(w.app);
      tap(button);
      w.open();
      await delay(50);
      assert.equal(w.gum.recorders, 1, 'the take runs');
      assert.equal(w.tracks[0].stops, 0, 'and keeps its microphone');
      assert.notEqual(w.app.annRec(), null, 'it is the live take');
      tap(button); // the same button is the stop while a take runs
      await delay(80);
      assert.equal(w.app.annRec(), null, 'the stop ended it');
      assert.equal(w.tracks[0].stops, 1, 'and released the microphone, once');
    });
  });
});
