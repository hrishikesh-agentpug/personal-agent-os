/**
 * Type-or-record on every multiple-choice question (operator 2026-11-27):
 * "Whenever you show me these step-by-step forms also give a text
 * box for me to write or record my answer ... sometimes I might not want to
 * pick any of the options that you've listed."
 *
 * Covers the three choice surfaces:
 *   - the wizard form widget's choice steps (`case 'form'` in renderWidgetCard),
 *   - the form-set renderer's choice steps (renderFormSet),
 *   - the single choice widget (`case 'choice'` in renderWidgetCard).
 *
 * Each asserts the escape field and the record button exist on a choice step
 * and that a typed (and, per surface, a recorded-transcribed) answer is what
 * gets submitted. The recorded path rides the shared step recorder
 * (stepRecorderControls) whose transcript comes from the dictations pipeline
 * (POST /api/v1/dictations → poll GET) — stubbed here.
 *
 * Harness: the form-set.test.ts idiom — REAL function sources sliced out of
 * public/app.js with a stubbed h()/localStorage/document and browser media
 * globals; a partial extraction would test a copy, not the app. The shared
 * recorder lives inside the form-set source window, so one slice shape serves
 * both sandboxes.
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

/** Extract [startNeedle, …endNeedle) — explicit boundaries, not sliceFn's
 *  `\nfunction` heuristic. */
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
  dataset: Record<string, unknown>;
  children: unknown[];
  appended: unknown[];
  append: (...kids: unknown[]) => void;
  replaceChildren: (...kids: unknown[]) => void;
  setAttribute: (k: string, v: unknown) => void;
  listeners: Record<string, Array<(...a: unknown[]) => void>>;
  addEventListener: (type: string, fn: (...a: unknown[]) => void) => void;
  click: () => void;
  querySelector: (sel: string) => unknown;
  value: string;
  disabled: boolean;
  title?: string;
  hidden: boolean;
  textContent: string;
}

function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  const init: unknown[] = children.flat(Infinity)
    .filter((c) => c !== null && c !== undefined && c !== false);
  const rec: Record<string, unknown> = {};
  const wired: Array<[string, (...a: unknown[]) => void]> = [];
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    // The real h() wires on* function attrs as event listeners, not attributes.
    if (k.startsWith('on') && typeof v === 'function') { wired.push([k.slice(2), v as (...a: unknown[]) => void]); continue; }
    rec[k] = v === true ? '' : String(v);
  }
  const el: FakeEl = {
    tag,
    attrs: rec,
    dataset: {},
    appended: [],
    get children() { return [...init, ...this.appended]; },
    append(this: FakeEl, ...kids: unknown[]) { this.appended.push(...kids.flat(Infinity)); },
    replaceChildren(this: FakeEl, ...kids: unknown[]) {
      init.length = 0;
      this.appended.length = 0;
      this.appended.push(...kids.flat(Infinity));
    },
    setAttribute(this: FakeEl, k: string, v: unknown) { this.attrs[k] = String(v); },
    listeners: {},
    addEventListener(this: FakeEl, type: string, fn: (...a: unknown[]) => void) {
      (this.listeners[type] ??= []).push(fn);
    },
    click(this: FakeEl) { for (const fn of this.listeners['click'] ?? []) fn(); },
    querySelector(this: FakeEl, sel: string) {
      const cls = sel.replace(/^\./, '');
      const pool = [...init, ...this.appended];
      return pool.find((c) => isEl(c) && String(c.attrs['class'] ?? '').split(' ').includes(cls)) ?? null;
    },
    value: '',
    disabled: false,
    hidden: false,
    textContent: '',
  };
  for (const [type, fn] of wired) el.addEventListener(type, fn);
  return el;
}

function isEl(x: unknown): x is FakeEl {
  return !!x && typeof x === 'object' && typeof (x as FakeEl).tag === 'string';
}

function walk(el: FakeEl): FakeEl[] {
  const out: FakeEl[] = [el];
  for (const c of el.children) if (isEl(c)) out.push(...walk(c));
  return out;
}

function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  if ('text' in node) return String((node as { text: unknown }).text);
  if (isEl(node)) return node.children.map(textOf).join('');
  return '';
}

function findAll(root: FakeEl, cls: string): FakeEl[] {
  return walk(root).filter((e) => String(e.attrs['class'] ?? '').split(' ').includes(cls));
}

function findBtn(root: FakeEl, label: string): FakeEl | undefined {
  return walk(root).find((e) => e.tag === 'button' && textOf(e) === label);
}

/** Option rows: the wizard and the single widget mark rows with
 *  `dataset.optValue`; the form-set marks nothing — its label text is the
 *  marker. */
function findOption(root: FakeEl, label: string): FakeEl | undefined {
  return walk(root).find((e) => e.tag === 'button'
    && (e.dataset['optValue'] === label || textOf(e).includes(label)));
}

function fire(el: FakeEl, type: string): void {
  for (const fn of el.listeners[type] ?? []) fn();
}

/** Icon-only mic standard: the mic glyph in the .mic-btn ring, no visible text. */
function assertIdleMic(btn: FakeEl): void {
  assert.equal(textOf(btn), '', 'no visible text on the recorder button');
  assert.ok(walk(btn).some((e) => e.attrs['class'] === 'mic-glyph'), 'idle shows the mic glyph');
  assert.ok(String(btn.attrs['class']).includes('mic-btn'), 'rides the .mic-btn ring');
  assert.ok(!String(btn.attrs['class']).includes('mic-btn-rec'), 'idle is not the recording state');
  assert.notEqual(btn.attrs['aria-label'], 'Stop recording');
  assert.ok(/^Record /.test(String(btn.attrs['aria-label'])), 'idle aria-label is the record title');
  assert.equal(btn.disabled, false);
}

/** Recording: stop glyph, recording class, 'Stop recording' label. */
function assertLiveStop(btn: FakeEl): void {
  assert.equal(textOf(btn), '', 'no visible text while recording');
  assert.equal(btn.attrs['aria-label'], 'Stop recording');
  assert.equal(btn.title, 'Stop recording');
  assert.ok(String(btn.attrs['class']).split(' ').includes('mic-btn-rec'), 'recording class set');
  assert.ok(walk(btn).some((e) => e.attrs['class'] === 'stop-glyph'), 'stop glyph shown');
}

const flush = async () => {
  for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r));
};

interface FakeLS {
  store: Map<string, string>;
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}
function makeLS(): FakeLS {
  return {
    store: new Map<string, string>(),
    getItem(k) { return this.store.has(k) ? this.store.get(k)! : null; },
    setItem(k, v) { this.store.set(k, v); },
    removeItem(k) { this.store.delete(k); },
  };
}

/** The browser-media stubs every sandbox needs for the record button to
 *  render (stepRecorderAvailable) and to finish a take. */
function makeMedia() {
  class FakeRecorder {
    mimeType = 'audio/webm';
    listeners: Record<string, Array<(ev?: unknown) => void>> = {};
    state = 'inactive';
    addEventListener(type: string, fn: (ev?: unknown) => void) { (this.listeners[type] ??= []).push(fn); }
    start() { this.state = 'recording'; }
    stop() {
      // A real take emits at least one dataavailable chunk before stopping.
      this.state = 'inactive';
      for (const fn of this.listeners['dataavailable'] ?? []) fn({ data: { size: 123 } });
      for (const fn of this.listeners['stop'] ?? []) fn();
    }
  }
  return {
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [] }),
      },
    },
    MediaRecorder: FakeRecorder,
  };
}

/** fetch stub speaking the dictations pipeline: POST → {id}, GET → done. */
function makeFetch(log: string[]) {
  return async (url: string, opts?: { method?: string }) => {
    log.push((opts?.method ?? 'GET') + ' ' + url);
    if (url.includes('/dictations') && (opts?.method ?? 'GET') === 'POST') {
      return { ok: true, json: async () => ({ id: 'dic-000000000001' }) };
    }
    if (url.includes('/dictations/dic-000000000001')) {
      return { ok: true, json: async () => ({ id: 'dic-000000000001', state: 'done', text: ' typed by voice ' }) };
    }
    return { ok: false, json: async () => ({}) };
  };
}

const SYNC_TIMERS = (fn: () => void) => { fn(); return 0; };
const DOC = { createTextNode: (t: string) => ({ text: t }) };

// ------------------------------------------------------- widget sandbox --

/** renderWidgetCard with the form-draft block it reads/writes: covers the
 *  wizard form widget AND the single choice widget. */
function widgetFns(opts: {
  submitted: Array<Record<string, unknown>>;
  notices: string[];
  marked: string[];
  fetchLog: string[];
}) {
  const src = appSrc();
  const start = src.indexOf('const FORM_DRAFT_PREFIX');
  const rwAt = src.indexOf('function renderWidgetCard(');
  assert.ok(start !== -1 && rwAt !== -1, 'widget slice anchors not found in public/app.js');
  const m = /\nfunction \w+\(/.exec(src.slice(rwAt + 1));
  assert.ok(m, 'renderWidgetCard slice end not found');
  // Two regions: the widget renderer AND the shared step recorder it calls
  // (the recorder lives ~10k chars earlier, inside the form-set window).
  const recStart = src.indexOf('// Shared step recorder');
  assert.ok(recStart !== -1, 'shared recorder block not found in public/app.js');
  const recSlice = src.slice(recStart, src.indexOf('/**\n * P5:', recStart));
  for (const n of ['function stepRecorderControls(', 'function stepRecorderTranscribe(', 'const stepRecActive']) {
    assert.ok(recSlice.includes(n), `recorder slice missing ${n}`);
  }
  const slice = recSlice + '\n' + src.slice(start, rwAt + 1 + m.index);
  for (const n of ['function renderWidgetCard(', 'function readFormDraft(', 'function writeFormDraft(']) {
    assert.ok(slice.includes(n), `widget slice missing ${n}`);
  }
  const media = makeMedia();
  const factory = new Function(
    'h', 'localStorage', 'setTimeout', 'document',
    'submitAnswer', 'markAnswered', 'widgetError',
    'checkIcon', 'planeIcon', 'externalLinkIcon', 'uploadIcon',
    'showNotice', 'invalidWidgetCard', 'micMark', 'stopIcon',
    'API', 'getToken', 'state', 'navigator', 'MediaRecorder', 'fetch', 'FormData', 'Blob',
    'parseParams',
    `${slice}\n; return { renderWidgetCard };`,
  );
  const state = { capture: null, choice: new Map<string, string>() };
  const api = factory(
    makeEl, makeLS(), SYNC_TIMERS, DOC,
    async (taskId: string, req: { request_id: string }, answer: unknown) => {
      opts.submitted.push({ taskId, requestId: req.request_id, answer });
    },
    (_card: unknown, req: { request_id: string }) => { opts.marked.push(req.request_id); },
    (_card: FakeEl, msg: string) => { opts.notices.push(msg); },
    () => makeEl('svg', null), () => makeEl('svg', null), () => makeEl('svg', null), () => makeEl('svg', null),
    (msg: string) => { opts.notices.push(msg); },
    (kind: string) => makeEl('div', { class: 'widget', dataset: { widgetKind: String(kind) } }),
    () => makeEl('svg', { class: 'mic-glyph' }), () => makeEl('svg', { class: 'stop-glyph' }),
    '/api/v1', () => 'test-token',
    state, media.navigator, media.MediaRecorder, makeFetch(opts.fetchLog),
    class { append() { /* FormData stub */ } },
    class { constructor(public parts: unknown[]) { /* Blob stub */ } },
    (req: unknown) => (req && typeof req === 'object'
      && typeof (req as Record<string, unknown>)['params'] === 'object')
      ? (req as Record<string, unknown>)['params'] as Record<string, unknown> : {},
  ) as { renderWidgetCard: (taskId: string, req: unknown) => FakeEl };
  return { renderWidgetCard: api.renderWidgetCard, state };
}

// -------------------------------------------------- form-set sandbox --

interface FormsetApi {
  formsetSteps: (data: unknown) => unknown;
  formsetPath: (steps: unknown[], index: number, answers: Record<string, string>) => number[];
  submitFormset: (mode: string, steps: unknown[], answers: Record<string, string>, data: unknown, taskId: string) => Promise<string>;
  renderFormSet: (data: unknown, task: unknown) => FakeEl | null;
  readFormsetDraft: (taskId: string) => { answers: Record<string, string>; at?: number; done?: boolean } | null;
}

function formsetFns(env: {
  ls: FakeLS;
  notices: string[];
  calls: Array<Record<string, unknown>>;
  fetchLog: string[];
}): FormsetApi {
  const src = appSrc();
  const slice = sliceFrom(src, 'const FORMSET_DRAFT_PREFIX',
    "/**\n * The comparison view's cards", 'formset block');
  for (const n of ['function formsetSteps(', 'async function submitFormset(',
    'function renderFormSet(', 'function stepRecorderControls(']) {
    assert.ok(slice.includes(n), `formset slice missing ${n}`);
  }
  const media = makeMedia();
  const factory = new Function(
    'h', 'localStorage', 'setTimeout', 'document',
    'createTask', 'checkIcon', 'showNotice', 'refreshConversation', 'scrollFollowUpIntoView', 'micMark', 'stopIcon',
    'API', 'getToken', 'navigator', 'MediaRecorder', 'fetch', 'FormData', 'Blob',
    `${slice}\n; return { formsetSteps, formsetPath, submitFormset, renderFormSet, readFormsetDraft };`,
  );
  return factory(
    makeEl, env.ls, SYNC_TIMERS, DOC,
    (args: Record<string, unknown>) => { env.calls.push(args); return Promise.resolve({ ok: true }); },
    () => makeEl('svg', null),
    (msg: unknown) => { env.notices.push(String(msg)); },
    () => Promise.resolve(), () => { /* scroll */ }, () => makeEl('svg', { class: 'mic-glyph' }),
    () => makeEl('svg', { class: 'stop-glyph' }),
    '/api/v1', () => 'test-token', media.navigator, media.MediaRecorder, makeFetch(env.fetchLog),
    class { append() { /* FormData stub */ } },
    class { constructor(public parts: unknown[]) { /* Blob stub */ } },
  ) as FormsetApi;
}

/** The .formset-stage child the renderer swaps per step. */
function stage(root: FakeEl): FakeEl {
  const s = findAll(root, 'formset-stage')[0];
  assert.ok(s, 'root must carry a .formset-stage');
  return s;
}

// -------------------------------------------------------------- fixtures --

const CHOICE_ONLY_WIZARD = {
  request_id: 'req-wiz',
  kind: 'form',
  prompt: 'A form',
  params: {
    steps: [{ id: 'plan', title: 'Which plan?', options: [{ label: 'Basic' }, { label: 'Pro' }] }],
  },
};

const CHOICE_ONLY_FORMSET = {
  type: 'form-set',
  title: 'Bank details',
  steps: [{ id: 'account', prompt: 'Which account?', options: [{ label: 'Savings' }, { label: 'Current' }] }],
};

// ------------------------------------------------------------ wizard form --

describe('wizard form choice steps carry type-or-record (operator 2026-11-27)', () => {
  it('a choice-only form shows the escape field and the record button', () => {
    const env = { submitted: [] as Array<Record<string, unknown>>, notices: [] as string[], marked: [] as string[], fetchLog: [] as string[] };
    const { renderWidgetCard } = widgetFns(env);
    const card = renderWidgetCard('vi-wiztask', CHOICE_ONLY_WIZARD);
    assert.equal(findAll(card, 'wizard-escape').length, 1, 'choice step must show the escape field');
    const recBtns = findAll(card, 'wizard-rec').filter((e) => e.tag === 'button');
    assert.equal(recBtns.length, 1, 'choice step must show the record button when recording is available');
    const escape = findAll(card, 'wizard-escape')[0];
    assert.equal(escape.attrs['placeholder'], 'Or type your own answer');
    assertIdleMic(recBtns[0]);
  });

  it('a typed answer is what gets submitted, and picking an option clears the typed text', () => {
    const env = { submitted: [] as Array<Record<string, unknown>>, notices: [] as string[], marked: [] as string[], fetchLog: [] as string[] };
    const { renderWidgetCard } = widgetFns(env);
    const card = renderWidgetCard('vi-wiztask', CHOICE_ONLY_WIZARD);
    const escape = findAll(card, 'wizard-escape')[0];
    escape.value = 'Pro but billed yearly';
    fire(escape, 'input');
    // typing must survive the update — the answer is visible, not only drafted
    assert.equal(findAll(card, 'wizard-escape')[0].value, 'Pro but billed yearly');
    // the picked option is replaced: no option row is checked
    const checked = walk(card).filter((e) => e.attrs['aria-checked'] === 'true');
    assert.equal(checked.length, 0, 'typing must un-check the option rows');
    const submit = findBtn(card, 'Submit answers');
    assert.ok(submit, 'single-step form shows Submit answers');
    assert.equal(submit!.disabled, false, 'a typed answer enables Submit');
    submit!.click();
    assert.deepEqual(env.submitted, [{
      taskId: 'vi-wiztask', requestId: 'req-wiz',
      answer: { kind: 'form', answers: { plan: 'Pro but billed yearly' } },
    }]);
    // picking an option clears the typed text and becomes the answer
    const opt = findOption(card, 'Pro');
    assert.ok(opt, 'option rows render');
    fire(opt!, 'click');
    assert.equal(findAll(card, 'wizard-escape')[0].value, '', 'picking an option clears the typed text');
    assert.equal(findOption(card, 'Pro')!.attrs['aria-checked'], 'true');
    const submit2 = findBtn(card, 'Submit answers');
    submit2!.click();
    assert.deepEqual(env.submitted[1]?.answer, { kind: 'form', answers: { plan: 'Pro' } });
  });

  it('typing over a picked option empties the stale selection dot (F2, 2026-11-27 ruling)', () => {
    const env = { submitted: [] as Array<Record<string, unknown>>, notices: [] as string[], marked: [] as string[], fetchLog: [] as string[] };
    const { renderWidgetCard } = widgetFns(env);
    const card = renderWidgetCard('vi-wiztask', CHOICE_ONLY_WIZARD);
    const opt = findOption(card, 'Pro');
    assert.ok(opt, 'option rows render');
    fire(opt!, 'click');
    // the pick re-renders the card — re-find the row the new DOM holds
    const picked = findOption(card, 'Pro')!;
    assert.ok(picked, 'the picked row renders');
    assert.equal(picked.attrs['aria-checked'], 'true', 'the pick checks the row');
    assert.equal(findAll(card, 'option-dot-fill').length, 1, 'the picked row shows its dot fill');
    const escape = findAll(card, 'wizard-escape')[0];
    escape.value = 'Pro but billed yearly';
    fire(escape, 'input');
    // typing updates inline — this `picked` node is the one the handler mutates
    assert.equal(picked.attrs['aria-checked'], 'false', 'typing un-checks the row');
    // The typed lane updates inline (no re-render), so the un-check must also
    // empty the dot the pick put in the row — else a dot survives on a row
    // that is no longer checked.
    const stale = walk(card).filter((e) => e.attrs['aria-checked'] === 'false'
      && findAll(e, 'option-dot-fill').length > 0);
    assert.equal(stale.length, 0, 'no un-checked row keeps a selection dot');
  });

  it('a finished recording becomes the step answer (dictations transcript)', async () => {
    const env = { submitted: [] as Array<Record<string, unknown>>, notices: [] as string[], marked: [] as string[], fetchLog: [] as string[] };
    const { renderWidgetCard } = widgetFns(env);
    const card = renderWidgetCard('vi-wiztask', CHOICE_ONLY_WIZARD);
    const rec = findAll(card, 'wizard-rec').find((e) => e.tag === 'button');
    assert.ok(rec, 'record button renders under canRecord stubs');
    rec!.click();
    await flush();
    assertLiveStop(rec!);
    rec!.click();
    await flush();
    assertIdleMic(rec!);
    assert.ok(env.fetchLog.some((l) => l.startsWith('POST /api/v1/dictations')), 'recording posts to the dictations pipeline');
    assert.equal(findAll(card, 'wizard-escape')[0].value, 'typed by voice', 'the transcript lands in the escape field');
    const checked = walk(card).filter((e) => e.attrs['aria-checked'] === 'true');
    assert.equal(checked.length, 0, 'a transcript replaces the picked option');
    const submit = findBtn(card, 'Submit answers');
    submit!.click();
    assert.deepEqual(env.submitted[0]?.answer, { kind: 'form', answers: { plan: 'typed by voice' } });
  });
});

// ------------------------------------------------------------- form-set --

describe('form-set choice steps carry the record button (escape already existed)', () => {
  it('a choice-only form-set shows the escape field and the record button', () => {
    const env = { ls: makeLS(), notices: [] as string[], calls: [] as Array<Record<string, unknown>>, fetchLog: [] as string[] };
    const api = formsetFns(env);
    const root = api.renderFormSet(CHOICE_ONLY_FORMSET, { task_id: 'vi-fs1' })!;
    assert.ok(root, 'choice-only form-set renders');
    assert.equal(findAll(stage(root), 'form-escape').length, 1, 'choice step shows its escape field');
    const recBtns = findAll(stage(root), 'wizard-rec').filter((e) => e.tag === 'button');
    assert.equal(recBtns.length, 1, 'choice step must show the record button when recording is available');
    assertIdleMic(recBtns[0]);
  });

  it('a typed answer is what gets submitted', async () => {
    const env = { ls: makeLS(), notices: [] as string[], calls: [] as Array<Record<string, unknown>>, fetchLog: [] as string[] };
    const api = formsetFns(env);
    const root = api.renderFormSet(CHOICE_ONLY_FORMSET, { task_id: 'vi-fs1' })!;
    const escape = findAll(stage(root), 'form-escape')[0];
    escape.value = 'Joint account in both names';
    fire(escape, 'input');
    assert.equal(findAll(stage(root), 'form-escape')[0].value, 'Joint account in both names');
    const checked = walk(stage(root)).filter((e) => e.attrs['aria-checked'] === 'true');
    assert.equal(checked.length, 0, 'typing un-checks the option rows');
    const submit = findBtn(root, 'Submit');
    assert.ok(submit, 'single-step form-set shows Submit');
    assert.equal(submit!.disabled, false);
    submit!.click();
    await flush();
    const text = String(env.calls[0]?.['text'] ?? '');
    assert.ok(text.includes('Joint account in both names'), 'the typed answer rides the submission');
    assert.ok(!text.includes('Savings') && !text.includes('Current'), 'the abandoned option does not');
  });

  it('a finished recording becomes the submitted answer', async () => {
    const env = { ls: makeLS(), notices: [] as string[], calls: [] as Array<Record<string, unknown>>, fetchLog: [] as string[] };
    const api = formsetFns(env);
    const root = api.renderFormSet(CHOICE_ONLY_FORMSET, { task_id: 'vi-fs1' })!;
    const rec = findAll(stage(root), 'wizard-rec').find((e) => e.tag === 'button');
    assert.ok(rec, 'record button renders');
    rec!.click();
    await flush();
    assertLiveStop(rec!);
    rec!.click();
    await flush();
    assert.equal(findAll(stage(root), 'form-escape')[0].value, 'typed by voice', 'the transcript lands in the escape field');
    assert.equal(walk(stage(root)).filter((e) => e.attrs['aria-checked'] === 'true').length, 0);
    const submit = findBtn(root, 'Submit');
    submit!.click();
    await flush();
    const text = String(env.calls[0]?.['text'] ?? '');
    assert.ok(text.includes('typed by voice'), 'the transcript is the submitted answer');
    assert.ok(!text.includes('Savings'), 'no option label rides along');
  });

  it('a finished recording is draft-persisted — the spoken answer survives a reload (F1, 2026-11-27 ruling)', async () => {
    const env = { ls: makeLS(), notices: [] as string[], calls: [] as Array<Record<string, unknown>>, fetchLog: [] as string[] };
    const api = formsetFns(env);
    const root = api.renderFormSet(CHOICE_ONLY_FORMSET, { task_id: 'vi-fs1' })!;
    const rec = findAll(stage(root), 'wizard-rec').find((e) => e.tag === 'button');
    assert.ok(rec, 'record button renders');
    rec!.click();
    await flush();
    assertLiveStop(rec!);
    rec!.click();
    await flush();
    assert.equal(findAll(stage(root), 'form-escape')[0].value, 'typed by voice', 'the transcript landed');
    // readFormsetDraft is the reload source of truth (a restored draft seeds
    // answers) — a spoken answer must be in it the moment it becomes the
    // step's answer, like every other answer-changing interaction.
    const draft = api.readFormsetDraft('vi-fs1');
    assert.ok(draft, 'a mid-flow draft exists after the recording');
    assert.equal(draft!.answers['account'], 'typed by voice', 'the spoken answer is in the reload draft');
    assert.equal(draft!.done, false, 'the draft is still mid-flow');
  });
});

// ------------------------------------------------- single choice widget --

describe('the single choice widget carries type-or-record (operator 2026-11-27)', () => {
  const CHOICE_REQ = {
    request_id: 'req-ch',
    kind: 'choice',
    prompt: 'Which plan?',
    params: { options: ['Basic', 'Pro'] },
  };

  it('shows the escape field and the record button under the options', () => {
    const env = { submitted: [] as Array<Record<string, unknown>>, notices: [] as string[], marked: [] as string[], fetchLog: [] as string[] };
    const { renderWidgetCard } = widgetFns(env);
    const card = renderWidgetCard('vi-chtask', CHOICE_REQ);
    assert.equal(findAll(card, 'choice-escape').length, 1, 'choice widget must show the escape field');
    const recBtns = findAll(card, 'wizard-rec').filter((e) => e.tag === 'button');
    assert.equal(recBtns.length, 1, 'choice widget must show the record button when recording is available');
  });

  it('a typed answer is what gets submitted; picking an option clears the typed text', () => {
    const env = { submitted: [] as Array<Record<string, unknown>>, notices: [] as string[], marked: [] as string[], fetchLog: [] as string[] };
    const { renderWidgetCard } = widgetFns(env);
    const card = renderWidgetCard('vi-chtask', CHOICE_REQ);
    const escape = findAll(card, 'choice-escape')[0];
    escape.value = 'Pro but billed yearly';
    fire(escape, 'input');
    assert.equal(walk(card).filter((e) => e.attrs['aria-checked'] === 'true').length, 0, 'typing un-checks the options');
    const send = walk(card).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Send answer')!;
    assert.equal(send.disabled, false, 'a typed answer enables Send');
    send.click();
    assert.deepEqual(env.submitted, [{
      taskId: 'vi-chtask', requestId: 'req-ch',
      answer: { kind: 'choice', value: 'Pro but billed yearly' },
    }]);
    const opt = findOption(card, 'Pro');
    fire(opt!, 'click');
    assert.equal(findAll(card, 'choice-escape')[0].value, '', 'picking an option clears the typed text');
    const send2 = walk(card).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Send answer')!;
    send2.click();
    assert.deepEqual(env.submitted[1]?.answer, { kind: 'choice', value: 'Pro' });
  });

  it('a finished recording is submitted as the value', async () => {
    const env = { submitted: [] as Array<Record<string, unknown>>, notices: [] as string[], marked: [] as string[], fetchLog: [] as string[] };
    const { renderWidgetCard } = widgetFns(env);
    const card = renderWidgetCard('vi-chtask', CHOICE_REQ);
    const rec = findAll(card, 'wizard-rec').find((e) => e.tag === 'button');
    rec!.click();
    await flush();
    rec!.click();
    await flush();
    assert.equal(findAll(card, 'choice-escape')[0].value, 'typed by voice', 'the transcript lands in the escape field');
    const send = walk(card).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Send answer')!;
    send.click();
    assert.deepEqual(env.submitted, [{
      taskId: 'vi-chtask', requestId: 'req-ch',
      answer: { kind: 'choice', value: 'typed by voice' },
    }]);
  });
});

// ------------------------------------------- recorder button standard --

describe('step recorder uses the standard mic button (2026-11-30)', () => {
  it('idle is the mic glyph with the title label; recording is Stop recording with an elapsed timer', async () => {
    const env = { ls: makeLS(), notices: [] as string[], calls: [] as Array<Record<string, unknown>>, fetchLog: [] as string[] };
    const api = formsetFns(env);
    const root = api.renderFormSet(CHOICE_ONLY_FORMSET, { task_id: 'vi-fs-ui' })!;
    const rec = findAll(stage(root), 'wizard-rec').find((e) => e.tag === 'button')!;
    assert.ok(rec, 'record button renders');
    assertIdleMic(rec);
    assert.equal(rec.attrs['aria-label'], 'Record voice answer');
    const status = findAll(stage(root), 'wizard-rec-status')[0];
    assert.ok(status, 'status span renders next to the button');
    rec.click();
    await flush();
    assertLiveStop(rec);
    assert.match(status.textContent, /^Recording \d+:\d{2}$/, 'elapsed timer format');
    rec.click();
    await flush();
    assertIdleMic(rec);
    assert.ok(!/^Recording/.test(status.textContent), 'timer text leaves with the take');
  });
});
