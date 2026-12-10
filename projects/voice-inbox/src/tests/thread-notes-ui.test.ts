/**
 * Conversation Notes and the Ask side thread — the PWA sheet (threadnotes WP-U,
 * 2026-11-30). Executes the REAL functions sliced out of public/app.js (the
 * slice-execute idiom) against a stub `h` that builds a plain tree, so every
 * assertion reads what the operator would see: labels, empty states, the
 * stale-save message, the answering/failed ask rows, and the API calls a tap
 * makes. No server is involved; the endpoint shapes are the C9 contract.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

type AnyFn = (...args: any[]) => any;
type Node = {
  tag: string; attrs: Record<string, any>; children: any[]; value: string;
  addEventListener: AnyFn; append: AnyFn; replaceChildren: AnyFn; focus: AnyFn; setAttribute: AnyFn; remove: AnyFn; classList: { toggle: AnyFn }; style: Record<string, string>;
};

/** A top-level `function <name>(` (or `async function`) through the first column-0 `}`. */
function sliceFunction(name: string): string {
  const plain = APP_SRC.indexOf(`\nfunction ${name}(`);
  const asyncAt = APP_SRC.indexOf(`\nasync function ${name}(`);
  const at = plain !== -1 ? plain : asyncAt;
  assert.notEqual(at, -1, `function ${name} not found in public/app.js`);
  const end = APP_SRC.indexOf('\n}', at + 1);
  assert.notEqual(end, -1, `function ${name} has no closing brace`);
  return APP_SRC.slice(at + 1, end + 2);
}

const FUNCS = [
  'notesFeatureOn', 'notesIcon', 'notesPencilIcon', 'notesLockIcon', 'bookmarkIcon', 'notesGlyph', 'notesEmpty', 'notesMetaMain', 'notesToolButton', 'notesButton', 'notesStatusText', 'saveToNotesButton', 'notesApiPath', 'notesRequestId',
  'notesSheetOpen', 'notesIsWide', 'notesClampVh', 'notesReadDockVh', 'notesSaveDockVh', 'notesDockLayout', 'notesRefHeight', 'notesKeyboardUp', 'notesDockPad',
  'closeNotesPanel', 'openNotesSheet', 'notesGrip', 'notesPaintable', 'notesErrorText', 'notesSheetChildren', 'renderNotesSheet', 'paintNotesBody', 'paintNotesFoot',
  'notesListView', 'notesViewerView', 'notesViewerOpen', 'notesViewerBack', 'notesViewerPatch', 'notesViewerDelete', 'notesAddFoot', 'notesAskView', 'notesAskFoot', 'notesEditorView', 'openNoteEditor',
  'notesEditorSet', 'notesAfterWrite', 'notesEditorFailed', 'notesEditorSave', 'notesEditorPin', 'notesEditorDelete',
  'notesEditorKeepMine', 'notesEditorDiscard', 'notesAddSave', 'notesRequestRefresh', 'refreshNotesSheet',
  'notesRefreshCore', 'sendNotesAsk', 'notesRetryAsk', 'pollNotesAsk', 'notesScrollToTurn', 'notesViewerQuote',
];

// Notes search (2026-12-02): sliced when present so the older suites keep running against a tree without them.
const SEARCH_FUNCS = [
  'notesSearchTerms', 'notesSearchMatches', 'notesSearchState', 'notesSearchBar', 'notesSearchOpenSet', 'notesSearchSet', 'notesSearchRun',
  'notesSearchResults', 'notesOpenFromSearch', 'stepRecorderCancel', 'notesSearchVoiceText', 'notesJumpConsume',
  'renderArchiveBody', 'loadArchivePage',
];
const hasFunction = (name: string): boolean => APP_SRC.includes(`\nfunction ${name}(`) || APP_SRC.includes(`\nasync function ${name}(`);

const SHAPES_SRC = readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8').replace(/^export /gm, '');
const RENDER_CONSTS = ['MARKDOWN_LINK_RE', 'EMPHASIS_RE', 'ANSWER_MAX_DEPTH'];
const RENDER_FUNCS = [
  'extractMarkdownLinks', 'extractLinks', 'splitEmphasis', 'linkTargetFor', 'parseInlineText', 'renderLines', 'paragraphs',
  'renderLabelValueBlock', 'renderHeadingBlock', 'renderListBlock', 'renderTableBlock', 'renderProseBlock', 'renderCodeBlock',
  'renderRawHtmlBlock', 'renderAttachImageBlock', 'renderDraftBlock',
];
const NOTE_FUNCS = ['noteBlocks', 'noteShape', 'renderNoteBody'];

/** A top-level `const NAME = …;` — one line, or through the first column-0 `};`. */
function sliceConst(name: string): string {
  const at = APP_SRC.indexOf(`\nconst ${name} = `);
  assert.notEqual(at, -1, `const ${name} not found in public/app.js`);
  const eol = APP_SRC.indexOf('\n', at + 1);
  const line = APP_SRC.slice(at + 1, eol).replace(/\r$/, '');
  if (!line.endsWith('{')) return line;
  const end = APP_SRC.indexOf('\n};', at + 1);
  return APP_SRC.slice(at + 1, end + 3);
}

interface ApiCall { path: string; opts: any }
interface Harness {
  fn: Record<string, AnyFn>;
  calls: ApiCall[];
  timers: Array<{ cb: AnyFn; ms: number }>;
  setNow: (ms: number) => void;
  open: (conv: any, extra?: Record<string, any>) => any;
  state: () => any;
  panel: () => any;
  docHooks: { qs: (sel: string) => any; appended: any[]; listeners: string[]; handlers: AnyFn[]; classes: Record<string, boolean>; active: any };
  composerCalls: any[];
  archiveEl: any;
  navCalls: any[];
  appState: any;
  rootEl: any;
  setWin: (w: any) => void;
  stepRecActive: Map<string, any>;
  stepRecSurface: Map<string, any>;
  setRec: (fn: any) => void;
}

/** Stub tree builder: what `h` returns in the sandbox. */
function makeNode(tag: string, attrs: Record<string, any> | null, children: any[]): Node {
  const node: Node = {
    tag, attrs: attrs || {}, children: [], value: '', style: {},
    addEventListener(ev: string, fn: AnyFn) { (this as any)['_on_' + ev] = fn; },
    // Mirrors the REAL DOM: replaceChildren stringifies null/undefined into a text node ("null"),
    // which is exactly the stray text the operator saw under Save. Only `false` is dropped by
    // neither, so it too becomes "false" — callers must filter before painting.
    replaceChildren(...kids: any[]) { this.children = kids.flat(Infinity).map((k) => (typeof k === 'object' && k !== null ? k : String(k))); },
    focus() {},
    append(...kids: any[]) { this.children.push(...kids); },
    setAttribute(k: string, v: any) { (this as any).attrs[k] = v; },
    remove() { (this as any).removed = true; },
    classList: { toggle() {} },
  };
  // `h` itself skips null/undefined/false children (as the real h does); only the raw
  // replaceChildren method above is strict.
  node.children = children.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false);
  return node;
}

function textOf(n: any): string {
  if (n === null || n === undefined || n === false) return '';
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  return (n.children || []).map(textOf).join(' ');
}
function findAll(n: any, pred: (x: Node) => boolean, out: Node[] = []): Node[] {
  if (!n || typeof n !== 'object') return out;
  if (n.attrs && pred(n)) out.push(n);
  for (const c of n.children || []) findAll(c, pred, out);
  return out;
}
const byText = (root: any, text: string) => findAll(root, (x) => x.tag === 'button' && textOf(x).trim() === text);
const allTexts = (nodes: any[]) => nodes.map(textOf).join(' | ');

class FakeApiError extends Error {
  status: number; serverError?: string; body?: any;
  constructor(status: number, serverError?: string, body?: any) {
    super('x'); this.status = status; this.serverError = serverError; this.body = body;
  }
}

function makeHarness(apiImpl: (path: string, opts: any, calls: ApiCall[]) => any): Harness {
  const calls: ApiCall[] = [];
  const timers: Array<{ cb: AnyFn; ms: number }> = [];
  const composerCalls: any[] = [];
  const navCalls: any[] = [];
  let nowMs = 1_000_000;
  const stubs = `
    const h = (tag, attrs, ...children) => makeNode(tag, attrs, children);
    const NOTES_GLYPHS = {};
    const strokeIcon = () => ({ tag: 'svg', attrs: {}, children: [] });
    const expandIcon = strokeIcon;
    const searchIcon = strokeIcon;
    const location = { href: 'https://vi.example/', origin: 'https://vi.example' };
    const noteUnhandledShape = () => {};
    const relativeTime = () => '5 min ago';
    const turnSummaryText = (task) => 'SUMMARY:' + task.task_id;
    const copyAnswerButton = (text, label) => h('button', { 'aria-label': label }, 'Copy');
    let recStub = null; const stepRecActive = new Map(); const stepRecSurface = new Map();
    const stepRecorderControls = (key, title, onT, onC) => (recStub ? recStub(key, title, onT, onC) : null);
    const armSheetKeyboard = () => {};
    const closeSheet = () => { sheetEl = null; };
    const openComposer = (o) => { composerCalls.push(o); };
    const replySteerMode = () => 'auto';
    const refreshConversation = () => Promise.resolve();
    const setTimeout = (cb, ms) => { timers.push({ cb, ms }); return timers.length; };
    const Date = { now: () => nowMs };
    const crypto = { randomUUID: () => 'uuid-0000-1111-2222-3333' };
    let sheetEl = null; let scrimEl = null; let sheetTrigger = null;
    let notesSheetState = null; let notesPanelEl = null; let notesPanelKeyHandler = null; let notesPanelResizeHandler = null;
    const NOTES_DOCK_VH_KEY = 'vi-notes-dock-vh'; const NOTES_DOCK_VH_MIN = 22; const NOTES_DOCK_VH_MAX = 80; const NOTES_DOCK_VH_DEFAULT = 42;
    const docHooks = { qs: () => null, appended: [], listeners: [], handlers: [], classes: {}, active: null };
    const document = {
      body: { classList: { toggle(c, on) { docHooks.classes[c] = on; }, remove() {} }, append: (...a) => docHooks.appended.push(...a) },
      addEventListener: (ev, fn) => { docHooks.listeners.push(ev); docHooks.handlers.push(fn); }, removeEventListener() {},
      querySelector: (sel) => docHooks.qs(sel),
      get activeElement() { return docHooks.active; },
      getElementById: (id) => (id === 'archive-rows' ? archiveEl : null),
      createTextNode: (text) => String(text),
    };
    const window = { innerWidth: 412, innerHeight: 900, addEventListener() {}, removeEventListener() {} };
    const rootEl = { style: { paddingTop: '', paddingBottom: '', props: {}, setProperty(k, v) { this.props[k] = v; }, removeProperty(k) { delete this.props[k]; } } };
    const viewRoot = () => rootEl;
    const state = { capture: null, view: 'archive', archive: null, notesJump: null };
    const navigate = (v, id) => { navCalls.push([v, id]); };
    const ARCHIVE_PAGE_SIZE = 20;
    const clearTimeout = () => {};
    const archiveMonthKey = () => null;
    const archiveMonthLabel = () => null;
    const conversationRow = (c) => h('div', { class: 'row' }, 'ROW:' + c.conversation_id);
    const emptyBlock = (a, b) => h('div', { class: 'empty' }, a, b);
    const listDisclosureRow = () => h('div', { class: 'disclosure' }, 'more');
    const archiveEl = h('div', { id: 'archive-rows' });
    const api = (path, opts) => { calls.push({ path, opts: opts || {} }); return apiImpl(path, opts || {}, calls); };
  `;
  // The real note rendering path: the classifier module, app.js's inline and block
  // renderers, and renderNoteBody.
  const render = SHAPES_SRC + '\n' + [...RENDER_CONSTS.map(sliceConst), ...RENDER_FUNCS.map(sliceFunction),
    sliceConst('NOTE_ITEM_LINE_RE'), ...NOTE_FUNCS.map(sliceFunction), sliceConst('ANSWER_COMPONENTS')].join('\n');
  const body = stubs + '\n' + render + '\n' + [...FUNCS, ...SEARCH_FUNCS.filter(hasFunction)].map(sliceFunction).join('\n') + `
    return {
      fn: { ${[...FUNCS, ...SEARCH_FUNCS.filter(hasFunction)].join(', ')} },
      navCalls, appState: state, archiveEl, stepRecActive, stepRecSurface, setRec(fn) { recStub = fn; },
      open(conv, extra) {
        notesPanelEl = makeNode('section', {}, []);
        notesPanelEl.style = {};
        notesSheetState = Object.assign({
          sheet: notesPanelEl, vh: 42, conv, convId: conv.conversation_id, tab: 'notes', expanded: false,
          notes: null, nstate: 'ready', updatedAt: null, auto: true, asks: null, editor: null, refreshAsked: false,
          addText: '', askText: '', askSource: 'typed', askBusy: false, askError: '', addBusy: false, addError: '', viewer: null, addLocked: false,
          statusBusy: false, askPolls: {}, askGaveUp: {}, fetchSeq: { notes: 0, asks: 0 }, sig: '',
          bodyEl: null, footEl: null, addInput: null, askInput: null,
        }, extra || {});
        notesSheetState.bodyEl = makeNode('div', {}, []);
        notesSheetState.footEl = makeNode('div', {}, []);
        return notesSheetState;
      },
      state() { return notesSheetState; },
      panel() { return notesPanelEl; },
      docHooks, rootEl, setWin(w) { Object.assign(window, w); },
    };`;
  const factory = new Function('makeNode', 'apiImpl', 'calls', 'timers', 'ApiError', 'getNow', 'composerCalls', 'navCalls', body.replace('nowMs', 'getNow()').replace(/Date = \{ now: \(\) => nowMs \}/, 'Date = { now: () => getNow() }'));
  // The harness body references `nowMs` only inside the Date stub (replaced above); keep the clock in this closure.
  const made = factory(makeNode, apiImpl, calls, timers, FakeApiError, () => nowMs, composerCalls, navCalls) as {
    navCalls: any[]; appState: any; archiveEl: any;
    fn: Record<string, AnyFn>; stepRecActive: Map<string, any>; stepRecSurface: Map<string, any>; setRec: (fn: any) => void; open: Harness['open']; state: Harness['state']; panel: () => any; docHooks: any; rootEl: any; setWin: (w: any) => void;
  };
  return { fn: made.fn, stepRecActive: made.stepRecActive, stepRecSurface: made.stepRecSurface, setRec: made.setRec, calls, timers, setNow: (ms) => { nowMs = ms; }, open: made.open, state: made.state, panel: made.panel, docHooks: made.docHooks, composerCalls, navCalls, appState: made.appState, archiveEl: made.archiveEl, rootEl: made.rootEl, setWin: made.setWin };
}

const CONV_ON = { conversation_id: 'vi-aaaaaaaaaaaa', notes: { count: 3, state: 'ready', updated_at: '2026-11-30T10:00:00Z' } };
const CONV_ZERO = { conversation_id: 'vi-aaaaaaaaaaaa', notes: { count: 0, state: 'never', updated_at: null } };
const NOTE = {
  id: 'cn-aaaaaaaaaaaa', text: 'Window: 45 days', source: 'auto', edited: false, pinned: false,
  locked: false, source_task_id: 'vi-bbbbbbbbbbbb', source_ask_id: null, version: 2,
  created_at: '2026-11-30T10:00:00Z', updated_at: '2026-11-30T10:00:00Z', marker: 'Updated automatically',
};
const ASK_BASE = {
  id: 'ca-aaaaaaaaaaaa', seq: 1, origin: 'thread', task_id: null, question: 'what is it?', question_source: 'typed',
  state: 'answered', answer: 'It is the brief.', ack: false, answered_by: 'x', source_line: null, error: null,
  created_at: '2026-11-30T10:00:00Z', answered_at: '2026-11-30T10:00:05Z',
};

const idle = () => Promise.resolve({ ok: true });

describe('notes entry points (app.js)', () => {
  const h = makeHarness(idle);

  it('notesStatusText gives the exact words for all five states', () => {
    const t = h.fn.notesStatusText;
    assert.equal(t('updating', null), 'Updating…');
    assert.equal(t('ready', null), 'Up to date');
    assert.equal(t('ready', '2026-11-30T10:00:00Z'), 'Up to date · 5 min ago');
    assert.equal(t('failed', null), 'Couldn’t update');
    assert.equal(t('off', null), 'Automatic notes are off');
    assert.equal(t('never', null), 'Not filled in yet');
  });

  it('notesErrorText shows only a full plain-sentence server error; code words fall back', () => {
    const t = h.fn.notesErrorText;
    assert.equal(t(new FakeApiError(404, 'not found'), 'FALLBACK'), 'FALLBACK');
    assert.equal(t(new FakeApiError(503, 'notes not available'), 'FALLBACK'), 'FALLBACK');
    assert.equal(t(new FakeApiError(409, 'That note changed.'), 'FALLBACK'), 'That note changed.');
    assert.equal(t(new Error('x'), 'FALLBACK'), 'FALLBACK');
  });

  it('notesFeatureOn is false without a notes summary and true with one (count 0 included)', () => {
    const on = h.fn.notesFeatureOn;
    assert.equal(on({}), false);
    assert.equal(on({ notes: null }), false);
    assert.equal(on(null), false);
    assert.equal(on({ notes: { count: 0, state: 'never', updated_at: null } }), true);
  });

  it('notesButton: the badge is hidden at 0, shows the count, and the control is labelled', () => {
    const zero = h.fn.notesButton(CONV_ZERO, 'topbar');
    const three = h.fn.notesButton(CONV_ON, 'act');
    assert.equal(zero.attrs['aria-label'], 'Notes and questions');
    assert.equal(zero.attrs.class, 'topbar-btn');
    assert.equal(three.attrs.class, 'act act-quiet icon-btn');
    const badge0 = findAll(zero, (x) => x.attrs.class === 'notes-badge')[0];
    const badge3 = findAll(three, (x) => x.attrs.class === 'notes-badge')[0];
    assert.equal(badge0.attrs.hidden, true);
    assert.equal(badge3.attrs.hidden, null);
    assert.equal(textOf(badge3), '3');
    assert.equal(h.fn.notesButton({ conversation_id: 'x' }, 'topbar'), null, 'feature off: no control at all');
  });

  it('saveToNotesButton carries the turn id and opens the editor with the turn summary; null when off', () => {
    assert.equal(h.fn.saveToNotesButton({ task_id: 'vi-bbbbbbbbbbbb' }, {}), null);
    const btn = h.fn.saveToNotesButton({ task_id: 'vi-bbbbbbbbbbbb' }, CONV_ON);
    assert.equal(btn.attrs['data-notes-task'], 'vi-bbbbbbbbbbbb');
    assert.equal(btn.attrs['aria-label'], 'Save to notes');
    assert.equal(btn.attrs.title, 'Save to notes');
  });
});

describe('renderConversationBody notes slot', () => {
  /** The real renderConversationBody over a scope proxy: only the names listed are stubbed. */
  function bodyHarness(): { render: (conv: any) => Node } {
    const slot = makeNode('span', { id: 'conv-notes-slot' }, []);
    const bodyEl = makeNode('div', { id: 'conv-body' }, []);
    const scope: Record<string, any> = {
      document: { getElementById: (id: string) => (id === 'conv-body' ? bodyEl : id === 'conv-notes-slot' ? slot : null) },
      h: (tag: string, attrs: any, ...kids: any[]) => makeNode(tag, attrs, kids),
      foldStartedInstead: (c: any) => ({ task_count: 1, ...c }),
      conversationHeaderWord: () => ({ tone: 't', text: 'Done' }),
      conversationFeedbackButton: () => null,
      conversationLines: () => ({ title: 'T', recap: '' }),
      statusDetailText: () => '',
      relativeTime: () => 'now',
      acknowledgeConversation: () => {},
      conversationProvenanceBlock: () => null,
      conversationTurns: () => [],
      groupCombinedTurns: (c: any) => c,
      attachCoveredFollowups: (c: any) => c,
      viewRoot: () => ({ classList: { add() {} } }),
      feedbackOriginBanner: () => null,
      forkOriginBanner: () => null,
      CANFAIL_S3_SCHEDULED_CARD_NEUTER: false,
      scheduledCard: () => null,
      annotationReviewPill: () => null,
      recordFooter: () => makeNode('div', {}, []),
      strokeIcon: () => ({ tag: 'svg', attrs: {}, children: [] }),
      relativeTimeStub: null,
    };
    const src = sliceFunction('notesFeatureOn') + '\n' + sliceFunction('notesIcon') + '\n' + sliceFunction('notesButton') + '\n'
      + sliceFunction('renderConversationBody') + '\nreturn renderConversationBody;';
    const proxy = new Proxy(scope, { has: (t, k) => typeof k === 'string' && k in t, get: (t, k) => t[k as string] });
    const run = new Function('scope', `with (scope) { ${src.replace('return renderConversationBody;', '')}\n return renderConversationBody; }`);
    const render = run(proxy) as AnyFn;
    return { render: (conv: any) => { render(conv); return slot; } };
  }

  it('fills the slot with the Notes and questions button only when conv.notes is present', () => {
    const { render } = bodyHarness();
    const off = render({ conversation_id: 'vi-aaaaaaaaaaaa', tasks: [] });
    assert.equal(off.children.length, 0, 'no notes summary: the slot stays empty');
    const on = render({ conversation_id: 'vi-aaaaaaaaaaaa', tasks: [], notes: { count: 2, state: 'ready', updated_at: null } });
    assert.equal(on.children.length, 1);
    assert.equal(on.children[0].attrs['aria-label'], 'Notes and questions');
    assert.equal(textOf(on.children[0]).trim(), '2');
    const offAgain = render({ conversation_id: 'vi-aaaaaaaaaaaa', tasks: [] });
    assert.equal(offAgain.children.length, 0, 'a conversation that lost the summary empties the slot again');
  });
});

describe('the sheet renders its tabs, labels and empty states', () => {
  it('header: two tabs Notes and Ask with aria-selected, a Close button, and an Expand control that flips to Collapse', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON);
    const kids = h.fn.notesSheetChildren(st);
    const tabs = findAll({ children: kids }, (x) => x.attrs.role === 'tab');
    assert.deepEqual(tabs.map(textOf), ['Notes', 'Ask']);
    assert.deepEqual(tabs.map((t) => t.attrs['aria-selected']), ['true', 'false']);
    assert.equal(findAll({ children: kids }, (x) => x.attrs['aria-label'] === 'Expand').length, 1);
    assert.equal(findAll({ children: kids }, (x) => x.attrs['aria-label'] === 'Close').length, 1);
    assert.equal(findAll({ children: kids }, (x) => /Notes and questions/.test(textOf(x))).length, 0, 'the separate pill is gone');
    st.expanded = true; st.tab = 'ask';
    const again = h.fn.notesSheetChildren(st);
    assert.equal(findAll({ children: again }, (x) => x.attrs['aria-label'] === 'Collapse').length, 1);
    assert.deepEqual(findAll({ children: again }, (x) => x.attrs.role === 'tab').map((t) => t.attrs['aria-selected']), ['false', 'true']);
  });

  it('Notes tab: empty list, status line, the quiet line, and the Add a note row', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [], nstate: 'ready', updatedAt: '2026-11-30T10:00:00Z' });
    const text = allTexts(h.fn.notesListView(st));
    assert.match(text, /Up to date · 5 min ago/);
    assert.match(text, /No notes yet\./);
    assert.match(text, /The assistant sees these notes when it works on this conversation\./);
    const foot = h.fn.notesAddFoot(st);
    assert.doesNotMatch(allTexts(foot), /Add a note/, 'no separate label paragraph: the placeholder is the label');
    assert.equal(findAll({ children: foot }, (x) => x.tag === 'textarea')[0].attrs['aria-label'], 'Add a note');
    assert.equal(findAll({ children: foot }, (x) => x.tag === 'textarea')[0].attrs.placeholder, 'Add a note');
    assert.equal(byLabel({ children: foot }, 'Save note').length, 1, 'the send action is a round icon button named by aria-label');
  });

  it('Notes tab: a note shows its marker, Pinned, and From this turn; a failed state offers Try again', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [{ ...NOTE, pinned: true }, { ...NOTE, id: 'cn-bbbbbbbbbbbb', source_task_id: null }], nstate: 'failed' });
    const nodes = h.fn.notesListView(st);
    const text = allTexts(nodes);
    assert.match(text, /Couldn’t update/);
    assert.equal(byText({ children: nodes }, 'Try again').length, 1);
    assert.match(text, /Window: 45 days/);
    assert.match(text, /Pinned/);
    assert.match(text, /Updated automatically/);
    assert.equal(byText({ children: nodes }, 'From this turn').length, 1, 'only the note with a source turn links to it');
  });

  it('Ask tab: the empty thread, the composer placeholder, and a loading line before the first fetch', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { tab: 'ask', asks: [] });
    assert.match(allTexts(h.fn.notesAskView(st)), /Ask anything about this conversation\. Questions stay here and never become part of the conversation\./);
    const foot = h.fn.notesAskFoot(st);
    const input = findAll({ children: foot }, (x) => x.tag === 'input')[0];
    assert.equal(input.attrs.placeholder, 'Ask about this conversation');
    assert.equal(byLabel({ children: foot }, 'Ask').length, 1, 'the send action is a round icon button named by aria-label');
    st.asks = null;
    assert.match(allTexts(h.fn.notesAskView(st)), /Loading…/);
  });

  it('Ask tab: answering shows Looking…; failed shows its error and Try again; busy rows link back to the turn', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, {
      tab: 'ask',
      asks: [
        { ...ASK_BASE, id: 'ca-000000000001', state: 'answering', answer: null, answered_at: null },
        { ...ASK_BASE, id: 'ca-000000000002', seq: 2, state: 'failed', answer: null, error: 'The helper is not reachable.' },
        { ...ASK_BASE, id: 'ca-000000000003', seq: 3, origin: 'busy', task_id: 'vi-bbbbbbbbbbbb', answer: 'It is running.', ack: false },
        { ...ASK_BASE, id: 'ca-000000000004', seq: 4, answer: 'Got it.', ack: true },
      ],
    });
    const nodes = h.fn.notesAskView(st);
    const text = allTexts(nodes);
    assert.match(text, /Looking…/);
    assert.match(text, /The helper is not reachable\./);
    assert.equal(byText({ children: nodes }, 'Try again').length, 1);
    assert.equal(byText({ children: nodes }, 'Asked while it was working').length, 1);
    // Save to notes only on answered, non-ack rows: the busy one with a real answer, not the ack, not answering/failed.
    assert.equal(byText({ children: nodes }, 'Save to notes').length, 1, 'ack rows and unsettled rows have no Save to notes');
    assert.match(text, /It is running\./);
    assert.match(text, /Got it\./);
  });
});

describe('the sheet talks to the C9 endpoints', () => {
  it('stale save: a 409 stale on PATCH shows the changed message with both choices, keeping the typed text', async () => {
    const h = makeHarness((path, opts) => {
      if (opts.method === 'PATCH') return Promise.reject(new FakeApiError(409, 'stale', { ok: false, error: 'stale', note: { ...NOTE, version: 3 } }));
      return Promise.resolve({ ok: true, notes: [], state: 'ready', updated_at: null, auto: true, asks: [] });
    });
    const st = h.open(CONV_ON, { notes: [NOTE], tab: 'notes' });
    st.editor = { note: NOTE, text: 'Window: 60 days', from: 'typed', taskId: null, askId: null, stale: false, error: '', busy: false, textEl: null };
    h.fn.paintNotesBody();
    await h.fn.notesEditorSave();
    const patch = h.calls.find((c) => c.opts.method === 'PATCH')!;
    assert.equal(patch.path, '/conversations/vi-aaaaaaaaaaaa/notes/cn-aaaaaaaaaaaa');
    assert.deepEqual(JSON.parse(patch.opts.body), { version: 2, text: 'Window: 60 days' });
    const text = textOf(st.bodyEl);
    assert.match(text, /This note changed while you were editing\./);
    assert.equal(byText(st.bodyEl, 'Keep mine as a new note').length, 1);
    assert.equal(byText(st.bodyEl, 'Discard mine').length, 1);
    assert.equal(findAll(st.bodyEl, (x) => x.tag === 'textarea')[0].value, 'Window: 60 days', 'the operator’s text survives the repaint');
  });

  it('Keep mine as a new note POSTs the typed text as a typed note', async () => {
    const h = makeHarness(() => Promise.resolve({ ok: true, notes: [], state: 'ready', updated_at: null, auto: true, asks: [] }));
    const st = h.open(CONV_ON, { notes: [NOTE] });
    st.editor = { note: NOTE, text: ' mine ', from: 'typed', taskId: null, askId: null, stale: true, error: '', busy: false, textEl: null };
    await h.fn.notesEditorKeepMine();
    const post = h.calls.find((c) => c.opts.method === 'POST')!;
    assert.equal(post.path, '/conversations/vi-aaaaaaaaaaaa/notes');
    assert.deepEqual(JSON.parse(post.opts.body), { text: 'mine', from: 'typed' });
    assert.equal(h.state().editor, null, 'the editor closes after a successful write');
  });

  it('a new note from a turn is trimmed and POSTed with from, task_id; Pin sends the version read; Delete is a DELETE', async () => {
    const h = makeHarness(() => Promise.resolve({ ok: true, notes: [], state: 'ready', updated_at: null, auto: true, asks: [] }));
    let st = h.open(CONV_ON, { notes: [] });
    st.editor = { note: null, text: '  keep this  ', from: 'turn', taskId: 'vi-bbbbbbbbbbbb', askId: null, stale: false, error: '', busy: false, textEl: null };
    await h.fn.notesEditorSave();
    assert.deepEqual(JSON.parse(h.calls[0].opts.body), { text: 'keep this', from: 'turn', task_id: 'vi-bbbbbbbbbbbb' });
    st = h.open(CONV_ON, { notes: [NOTE] });
    st.editor = { note: NOTE, text: NOTE.text, from: 'typed', taskId: null, askId: null, stale: false, error: '', busy: false, textEl: null };
    h.calls.length = 0;
    await h.fn.notesEditorPin();
    assert.equal(h.calls[0].opts.method, 'PATCH');
    assert.deepEqual(JSON.parse(h.calls[0].opts.body), { version: 2, pinned: true });
    st = h.open(CONV_ON, { notes: [NOTE] });
    st.editor = { note: NOTE, text: NOTE.text, from: 'typed', taskId: null, askId: null, stale: false, error: '', busy: false, textEl: null };
    h.calls.length = 0;
    await h.fn.notesEditorDelete();
    assert.equal(h.calls[0].opts.method, 'DELETE');
    assert.equal(h.calls[0].path, '/conversations/vi-aaaaaaaaaaaa/notes/cn-aaaaaaaaaaaa');
  });

  it('opening on a never-filled conversation asks for one refresh, once, across several poll refreshes', async () => {
    const h = makeHarness((path, opts) => {
      if (path.endsWith('/notes')) return Promise.resolve({ ok: true, notes: [], state: 'never', updated_at: null, auto: true });
      if (path.endsWith('/asks')) return Promise.resolve({ ok: true, asks: [] });
      return Promise.resolve({ ok: true, state: 'updating' });
    });
    h.open(CONV_ZERO, { nstate: 'never' });
    await h.fn.refreshNotesSheet();
    await h.fn.refreshNotesSheet();
    await h.fn.refreshNotesSheet();
    const refreshes = h.calls.filter((c) => c.path.endsWith('/notes/refresh'));
    assert.equal(refreshes.length, 1);
    assert.equal(refreshes[0].opts.method, 'POST');
  });

  it('automatic notes off: the status says so and no refresh is requested', async () => {
    const h = makeHarness((path) => {
      if (path.endsWith('/notes')) return Promise.resolve({ ok: true, notes: [], state: 'off', updated_at: null, auto: false });
      return Promise.resolve({ ok: true, asks: [] });
    });
    const st = h.open(CONV_ZERO, { nstate: 'never' });
    await h.fn.refreshNotesSheet();
    assert.equal(h.calls.filter((c) => c.path.endsWith('/notes/refresh')).length, 0);
    assert.match(textOf(st.bodyEl), /Automatic notes are off/);
  });

  it('sendNotesAsk POSTs the trimmed question with its source and a fresh request id, then polls the answering row', async () => {
    const answering = { ...ASK_BASE, state: 'answering', answer: null, answered_at: null };
    const h = makeHarness((path, opts) => {
      if (opts.method === 'POST') return Promise.resolve({ ok: true, ask: answering });
      return Promise.resolve({ ok: true, ask: { ...ASK_BASE } });
    });
    const st = h.open(CONV_ON, { tab: 'ask', asks: [], askText: ' what is it? ', askSource: 'spoken' });
    await h.fn.sendNotesAsk(st.askText, st.askSource);
    const post = h.calls[0];
    assert.equal(post.path, '/conversations/vi-aaaaaaaaaaaa/asks');
    assert.deepEqual(JSON.parse(post.opts.body), { question: 'what is it?', source: 'spoken', client_request_id: 'uuid-0000-1111-2222-3333' });
    assert.equal(st.askText, '', 'the composer clears once sent');
    assert.equal(st.askSource, 'typed', 'the spoken marker is spent');
    assert.match(textOf(st.bodyEl), /Looking…/);
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 1500);
    // The poll fires: the row settles and no further timer is armed.
    await h.timers[0].cb();
    assert.equal(h.calls[1].path, '/conversations/vi-aaaaaaaaaaaa/asks/ca-aaaaaaaaaaaa');
    assert.match(textOf(st.bodyEl), /It is the brief\./);
    assert.equal(h.timers.length, 1);
  });

  it('the answer poll gives up after 90 seconds and is not re-armed by a later refresh', async () => {
    const answering = { ...ASK_BASE, state: 'answering', answer: null, answered_at: null };
    const h = makeHarness((path, opts) => {
      if (path.endsWith('/asks/' + ASK_BASE.id)) return Promise.resolve({ ok: true, ask: answering });
      if (path.endsWith('/asks')) return Promise.resolve({ ok: true, asks: [answering] });
      return Promise.resolve({ ok: true, notes: [], state: 'ready', updated_at: null, auto: true });
    });
    const st = h.open(CONV_ON, { tab: 'ask', asks: [answering] });
    h.fn.pollNotesAsk(ASK_BASE.id);
    h.setNow(1_000_000 + 91_000);
    await h.timers[0].cb();
    assert.equal(h.timers.length, 1, 'no new timer past 90 s');
    assert.equal(st.askGaveUp[ASK_BASE.id], true);
    await h.fn.refreshNotesSheet();
    assert.equal(h.timers.length, 1, 'a later refresh does not restart the poll');
  });

  it('a failed ask retries through POST /asks/:id/retry', async () => {
    const failed = { ...ASK_BASE, state: 'failed', answer: null, error: 'It did not work.' };
    const h = makeHarness(() => Promise.resolve({ ok: true, ask: { ...failed, state: 'answering', error: null } }));
    const st = h.open(CONV_ON, { tab: 'ask', asks: [failed] });
    await h.fn.notesRetryAsk(failed.id);
    assert.equal(h.calls[0].path, '/conversations/vi-aaaaaaaaaaaa/asks/ca-aaaaaaaaaaaa/retry');
    assert.equal(h.calls[0].opts.method, 'POST');
    assert.match(textOf(st.bodyEl), /Looking…/);
  });

  it('a note open in the editor is never re-rendered by a poll refresh', async () => {
    const h = makeHarness((path) => (path.endsWith('/asks')
      ? Promise.resolve({ ok: true, asks: [] })
      : Promise.resolve({ ok: true, notes: [{ ...NOTE, text: 'changed on the server' }], state: 'ready', updated_at: null, auto: true })));
    const st = h.open(CONV_ON, { notes: [NOTE] });
    st.editor = { note: NOTE, text: 'my draft', from: 'typed', taskId: null, askId: null, stale: false, error: '', busy: false, textEl: null };
    h.fn.paintNotesBody();
    const before = st.bodyEl.children;
    await h.fn.refreshNotesSheet();
    assert.equal(st.bodyEl.children, before, 'the editor body is the same node list');
    assert.equal(st.notes[0].text, 'changed on the server', 'the data still updates underneath');
  });
});


describe('the docked, non-modal panel', () => {
  it('opens as a complementary region with no scrim and no aria-modal, and stays open while the conversation re-renders', () => {
    const h = makeHarness(idle);
    h.fn.openNotesSheet(CONV_ON, 'notes');
    const panel = h.panel();
    assert.equal(panel.attrs.role, 'complementary');
    assert.equal(panel.attrs['aria-label'], 'Notes and questions');
    assert.equal(panel.attrs['aria-modal'], undefined, 'no aria-modal');
    assert.equal(h.docHooks.appended.length, 1, 'only the panel is appended: no scrim');
    assert.doesNotMatch(String(h.docHooks.appended[0].attrs.class), /scrim/);
    assert.equal(h.fn.notesSheetOpen(), true);
    assert.deepEqual(h.docHooks.listeners, ['keydown'], 'Escape handler only: no focus trap');
  });

  it('notesScrollToTurn scrolls the conversation and keeps the panel open', () => {
    const h = makeHarness(idle);
    h.fn.openNotesSheet(CONV_ON, 'notes');
    let scrolled: any = null;
    h.docHooks.qs = (sel: string) => ({ scrollIntoView: (o: any) => { scrolled = { sel, o }; } });
    h.fn.notesScrollToTurn('vi-bbbbbbbbbbbb');
    assert.equal(scrolled.sel, '[data-notes-task="vi-bbbbbbbbbbbb"]');
    assert.equal(h.fn.notesSheetOpen(), true, 'the panel is still open');
    assert.equal(h.panel().removed, undefined);
  });

  it('the Close button closes the panel', () => {
    const h = makeHarness(idle);
    h.fn.openNotesSheet(CONV_ON, 'notes');
    const close = findAll({ children: h.panel().children }, (x) => x.attrs['aria-label'] === 'Close')[0];
    assert.ok(close, 'Close button rendered');
    const panel = h.panel();
    close.attrs.onclick();
    assert.equal(panel.removed, true);
    assert.equal(h.panel(), null);
    assert.equal(h.fn.notesSheetOpen(), false);
  });

  it('the dock height is clamped to 22-80vh', () => {
    const h = makeHarness(idle);
    assert.equal(h.fn.notesClampVh(5), 22);
    assert.equal(h.fn.notesClampVh(99), 80);
    assert.equal(h.fn.notesClampVh(50), 50);
    assert.equal(h.fn.notesClampVh('junk'), 42);
  });
});

describe('the Notes panel hangs from the top bar on phones', () => {
  const TOPBAR_H = 68;
  const openPhone = () => {
    const h = makeHarness(idle);
    h.docHooks.qs = (sel: string) => (sel === '.topbar' ? { offsetHeight: TOPBAR_H } : null);
    h.fn.openNotesSheet(CONV_ON, 'notes');
    return h;
  };
  const pxOf = (vh: number) => Math.round(900 * vh / 100);

  it('(a) sits flush under the measured top bar with no bottom; the conversation gets top padding equal to the panel height and no bottom padding', () => {
    const h = openPhone();
    const st = h.panel().style;
    assert.equal(st.top, TOPBAR_H + 'px');
    assert.equal(st.bottom, '');
    assert.equal(st.height, pxOf(42) + 'px');
    assert.equal(h.rootEl.style.paddingTop, pxOf(42) + 'px');
    assert.equal(h.rootEl.style.paddingBottom, '');
    assert.equal(h.rootEl.style.props['--notes-top-pad'], pxOf(42) + 'px');
  });

  it('re-measures the top bar when the layout runs again (resize)', () => {
    const h = openPhone();
    h.docHooks.qs = (sel: string) => (sel === '.topbar' ? { offsetHeight: 90 } : null);
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.top, '90px');
  });

  it('(b) closing gives the top padding back', () => {
    const h = openPhone();
    h.fn.closeNotesPanel();
    assert.equal(h.rootEl.style.paddingTop, '');
    assert.equal(h.rootEl.style.paddingBottom, '');
    assert.equal(h.rootEl.style.props['--notes-top-pad'], undefined);
  });

  it('(c) dragging the grip DOWN grows the panel, UP shrinks it; ArrowDown grows, ArrowUp shrinks', () => {
    const h = openPhone();
    const st = h.state();
    const grip: any = findAll(h.panel(), (x) => x.attrs['aria-label'] === 'Resize notes panel')[0]!;
    assert.ok(grip, 'grip rendered');
    const startVh = st.vh;
    grip._on_pointerdown({ clientY: 300, pointerId: 1, preventDefault() {} });
    grip._on_pointermove({ clientY: 390 });
    assert.equal(st.vh, startVh + 10, 'down 90px of 900 = +10vh');
    assert.equal(h.panel().style.height, pxOf(52) + 'px');
    assert.equal(h.rootEl.style.paddingTop, pxOf(52) + 'px');
    grip._on_pointermove({ clientY: 210 });
    assert.equal(st.vh, startVh - 10, 'up shrinks');
    grip._on_pointerup({});
    const before = st.vh;
    grip._on_keydown({ key: 'ArrowDown', preventDefault() {} });
    assert.equal(st.vh, before + 6);
    grip._on_keydown({ key: 'ArrowUp', preventDefault() {} });
    assert.equal(st.vh, before);
  });

  it('(d) the grip is the LAST child of the panel, after the composer foot; the header is first', () => {
    const h = openPhone();
    const kids = h.panel().children;
    assert.equal(kids[kids.length - 1].attrs['aria-label'], 'Resize notes panel');
    assert.equal(kids[0].attrs.class, 'notes-head');
    assert.equal(kids[kids.length - 2].attrs.class, 'notes-foot');
  });

  it('keeps the reader in place: opening while scrolled scrolls by the added padding, closing by the same back', () => {
    const h = makeHarness(idle);
    const scrolls: number[] = [];
    h.setWin({ scrollY: 500, scrollBy: (_x: number, y: number) => scrolls.push(y) });
    h.fn.openNotesSheet(CONV_ON, 'notes');
    assert.deepEqual(scrolls, [pxOf(42)]);
    h.fn.closeNotesPanel();
    assert.deepEqual(scrolls, [pxOf(42), -pxOf(42)]);
  });

  it('(e) wide layout is untouched: no inline top/bottom, no padding, no grip', () => {
    const h = makeHarness(idle);
    h.setWin({ innerWidth: 1280 });
    h.fn.openNotesSheet(CONV_ON, 'notes');
    const st = h.panel().style;
    assert.equal(st.top, '');
    assert.equal(st.bottom, '');
    assert.equal(st.height, '');
    assert.equal(h.rootEl.style.paddingTop, '');
    assert.equal(h.docHooks.classes['notes-dock-wide'], true, 'right-column class set');
    assert.equal(findAll(h.panel(), (x) => x.attrs['aria-label'] === 'Resize notes panel').length, 0);
  });

  it('KB1 the keyboard (innerHeight 844 -> 500, same width) does not shrink the panel while it still fits; the conversation padding follows', () => {
    const h = openPhone();
    h.setWin({ innerWidth: 390, innerHeight: 844 });
    h.fn.notesDockLayout();
    const open = Math.round(844 * 42 / 100); // 354
    assert.equal(h.panel().style.height, open + 'px');
    h.docHooks.active = { tagName: 'TEXTAREA' }; // the composer has focus
    h.setWin({ innerHeight: 500 }); // keyboard up: 354 <= 500 - 68
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, open + 'px', 'panel keeps its size under the keyboard');
    assert.equal(h.rootEl.style.paddingTop, open + 'px');
    h.setWin({ innerHeight: 844 }); // keyboard closed
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, open + 'px');
  });

  it('KB2 the panel only shrinks when it would literally not fit; a width change resets the reference', () => {
    const h = openPhone();
    h.setWin({ innerWidth: 390, innerHeight: 844 });
    h.fn.notesDockLayout();
    h.state().expanded = true; // 80vh of 844 = 675
    h.docHooks.active = { tagName: 'TEXTAREA' };
    h.setWin({ innerHeight: 500 });
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, (500 - TOPBAR_H) + 'px', 'clamped to what is left under the top bar');
    h.setWin({ innerWidth: 844, innerHeight: 390 }); // rotation: new reference
    h.state().expanded = false;
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, Math.round(390 * 42 / 100) + 'px', 'reference reset on width change');
  });

  it('KB3 dragging the grip with the keyboard open uses the stable reference height (no jump)', () => {
    const h = openPhone();
    h.setWin({ innerWidth: 390, innerHeight: 844 });
    h.fn.notesDockLayout();
    h.docHooks.active = { tagName: 'TEXTAREA' };
    h.setWin({ innerHeight: 500 });
    const st = h.state();
    const grip: any = findAll(h.panel(), (x) => x.attrs['aria-label'] === 'Resize notes panel')[0]!;
    const startVh = st.vh;
    grip._on_pointerdown({ clientY: 300, pointerId: 1, preventDefault() {} });
    grip._on_pointermove({ clientY: 300 + 84.4 });
    assert.ok(Math.abs(st.vh - (startVh + 10)) < 0.01, `84.4px of the 844 reference = +10vh, got ${st.vh - startVh}`);
  });

  it('KB5 a height change with NO text field focused is a real window resize (split screen, short desktop window): the panel scales with it, only a focused field means keyboard', () => {
    const h = openPhone();
    h.setWin({ innerWidth: 390, innerHeight: 844 });
    h.fn.notesDockLayout();
    h.setWin({ innerHeight: 600 }); // nothing focused: the window itself got shorter
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, Math.round(600 * 42 / 100) + 'px', 'panel follows a real resize');
    h.setWin({ innerHeight: 844 });
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, Math.round(844 * 42 / 100) + 'px');
    h.docHooks.active = { tagName: 'TEXTAREA' }; // a field has focus: keyboard
    h.setWin({ innerHeight: 500 });
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, Math.round(844 * 42 / 100) + 'px', 'a focused field keeps the reference');
    h.docHooks.active = { tagName: 'INPUT' };
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, Math.round(844 * 42 / 100) + 'px');
  });

  it('KB6 once the keyboard has shrunk the window it stays the cause until the height grows back: focus leaving the field (Close search) does not drop the reference on the next layout', () => {
    const h = openPhone();
    h.setWin({ innerWidth: 390, innerHeight: 844 });
    h.fn.notesDockLayout();
    h.docHooks.active = { tagName: 'INPUT' };
    h.setWin({ innerHeight: 500 });
    h.fn.notesDockLayout();
    h.docHooks.active = { tagName: 'BUTTON' }; // Close search hands focus to the magnifier; the keyboard may still be on its way down
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, Math.round(844 * 42 / 100) + 'px', 'reference kept after focus left the field');
    h.setWin({ innerHeight: 844 }); // keyboard gone
    h.fn.notesDockLayout();
    h.setWin({ innerHeight: 600 }); // now a real resize
    h.fn.notesDockLayout();
    assert.equal(h.panel().style.height, Math.round(600 * 42 / 100) + 'px', 'a later unfocused shrink follows the window again');
  });

  it('KB4 while the search row is open the Add-a-note composer is not painted; closing brings it back; the Ask composer is unaffected', () => {
    const h = openPhone();
    const st = h.state();
    st.notes = [NOTE];
    h.fn.renderNotesSheet();
    assert.ok(st.footEl.children.length > 0, 'composer present');
    h.fn.notesSearchOpenSet(st, true);
    assert.equal(st.footEl.children.length, 0, 'composer gone while searching');
    h.fn.notesSearchOpenSet(st, false);
    assert.ok(st.footEl.children.length > 0, 'composer back after closing search');
  });
});

describe('no stray "null" text in the panel', () => {
  const hasText = (nodes: any[], word: string) => {
    const walk = (n: any): boolean => (typeof n === 'string' ? n === word : !!n && (n.children || []).some(walk));
    return nodes.some(walk);
  };

  it('renderNotesSheet over a real-DOM replaceChildren paints no "null" text node in either tab', () => {
    const h = makeHarness(idle);
    for (const tab of ['notes', 'ask']) {
      h.fn.openNotesSheet(CONV_ON, tab);
      const st = h.state();
      st.notes = [NOTE]; st.asks = [{ ...ASK_BASE }]; st.addError = ''; st.askError = '';
      h.fn.renderNotesSheet();
      const panel = h.panel();
      assert.equal(hasText([panel], 'null'), false, `no "null" in the ${tab} tab`);
      assert.equal(hasText([panel], 'undefined'), false);
      assert.equal(hasText([panel], 'false'), false);
      assert.ok(st.footEl.children.length > 0, 'the composer foot is painted');
    }
  });

  it('can fail: the unfiltered paint (old behaviour) puts "null" on the page', () => {
    const h = makeHarness(idle);
    h.fn.openNotesSheet(CONV_ON, 'notes');
    const st = h.state();
    st.footEl.replaceChildren(...h.fn.notesAddFoot(st), null);
    assert.equal(hasText(st.footEl.children, 'null'), true, 'the stub DOM must expose a null child');
  });
});

const byLabel = (root: any, label: string) => findAll(root, (x) => x.attrs && x.attrs['aria-label'] === label);
const LOCKED_NOTE = { ...NOTE, id: 'cn-cccccccccccc', locked: true, pinned: true, text: 'Brief https://x.example/a long text', version: 5 };
const okList = (notes: any[] = []) => Promise.resolve({ ok: true, notes, state: 'ready', updated_at: null, auto: true, asks: [] });

describe('notes read view, pencil edit and locking (app.js)', () => {
  it('card tap opens the READ view: Edit note pencil, full text, no textarea; the pencil opens the editor; Cancel returns to the read view', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [NOTE] });
    const list = h.fn.notesListView(st);
    const card = findAll({ children: list }, (x) => x.attrs && x.attrs.role === 'button' && x.attrs.tabindex === '0')[0]!;
    card.attrs.onclick({ target: { closest: () => null } });
    assert.ok(st.viewer, 'tap sets the viewer');
    assert.equal(st.editor, null, 'tap never opens the editor');
    const body = h.state().bodyEl;
    assert.equal(findAll(body, (x) => x.tag === 'textarea').length, 0, 'read view has no textarea');
    assert.equal(byLabel(body, 'Edit note').length, 1);
    assert.equal(byText(body, '‹ Notes').length, 1);
    assert.match(textOf(body), /Window: 45 days/);
    byLabel(body, 'Edit note')[0].attrs.onclick();
    assert.equal(st.viewer, null);
    assert.ok(st.editor && st.editor.note.id === NOTE.id);
    assert.equal(findAll(h.state().bodyEl, (x) => x.tag === 'textarea').length, 1, 'the pencil makes it editable');
    h.fn.notesEditorDiscard();
    assert.equal(st.editor, null);
    assert.ok(st.viewer && st.viewer.note.id === NOTE.id, 'Cancel returns to the read view');
    assert.equal(findAll(h.state().bodyEl, (x) => x.tag === 'textarea').length, 0);
  });

  it('Enter on a card also opens the read view; a new-note editor Cancel goes to the list', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [NOTE] });
    const card = findAll({ children: h.fn.notesListView(st) }, (x) => x.attrs && x.attrs.role === 'button' && x.attrs.tabindex === '0')[0]!;
    card.attrs.onkeydown({ key: 'Enter', target: card, currentTarget: card });
    assert.ok(st.viewer);
    h.fn.openNoteEditor(CONV_ON, { text: 'new', from: 'turn', taskId: 'vi-bbbbbbbbbbbb' });
    h.fn.notesEditorDiscard();
    assert.equal(st.viewer, null);
    assert.equal(st.editor, null);
  });

  it('locked: the list card and the read view show Locked; the read view offers Unlock; an unlocked note offers Lock', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [LOCKED_NOTE, NOTE] });
    const listText = allTexts(h.fn.notesListView(st));
    assert.equal((listText.match(/Locked/g) || []).length, 1, 'only the locked note carries the glyph label');
    h.fn.notesViewerOpen(LOCKED_NOTE);
    assert.match(textOf(h.state().bodyEl), /Locked/);
    assert.equal(byLabel(h.state().bodyEl, 'Unlock').length, 1);
    h.fn.notesViewerOpen(NOTE);
    assert.equal(byLabel(h.state().bodyEl, 'Lock').length, 1);
  });

  it('read view toolbar: Pin/Lock are aria-pressed icon buttons, Delete and Edit note are named, all carry a title', () => {
    const h = makeHarness(idle);
    h.open(CONV_ON, { notes: [LOCKED_NOTE, NOTE] });
    h.fn.notesViewerOpen(LOCKED_NOTE);
    const body = h.state().bodyEl;
    const unpin = byLabel(body, 'Unpin')[0]!;
    const unlock = byLabel(body, 'Unlock')[0]!;
    assert.equal(unpin.attrs['aria-pressed'], 'true');
    assert.equal(unlock.attrs['aria-pressed'], 'true');
    for (const label of ['Unpin', 'Unlock', 'Quote in a new message', 'Delete', 'Edit note']) {
      const btn = byLabel(body, label)[0]!;
      assert.ok(btn && btn.attrs.title, label + ' has a tooltip');
    }
    h.fn.notesViewerOpen(NOTE);
    assert.equal(byLabel(h.state().bodyEl, 'Pin')[0]!.attrs['aria-pressed'], 'false');
    assert.equal(byLabel(h.state().bodyEl, 'Lock')[0]!.attrs['aria-pressed'], 'false');
  });

  it('read view: "Quote in a new message" sits before Delete, closes the panel and opens a reply composer with the note quoted', () => {
    const h = makeHarness(idle);
    h.open(CONV_ON, { notes: [NOTE] });
    h.fn.notesViewerOpen(NOTE);
    const tools = findAll(h.state().bodyEl, (x) => x.tag === 'button' && /\bnotes-tool\b/.test(String(x.attrs.class || '')))
      .map((b) => b.attrs['aria-label']);
    assert.ok(tools.indexOf('Quote in a new message') !== -1, 'button exists');
    assert.ok(tools.indexOf('Quote in a new message') < tools.indexOf('Delete'), 'placed before Delete');
    const btn = byLabel(h.state().bodyEl, 'Quote in a new message')[0]!;
    btn.attrs.onclick();
    assert.equal(h.composerCalls.length, 1);
    const call = h.composerCalls[0];
    assert.equal(call.conv, CONV_ON);
    assert.equal(call.steer, 'auto');
    assert.deepEqual(call.quotes, [NOTE]);
    assert.equal((h.panel() as any), null, 'the notes panel is closed');
  });

  it('Lock and Pin from the read view PATCH with the version and repaint with the returned note; Delete returns to the list', async () => {
    const h = makeHarness((path, opts) => {
      if (opts.method === 'PATCH') return Promise.resolve({ ok: true, note: { ...NOTE, locked: true, version: 3 } });
      if (opts.method === 'DELETE') return Promise.resolve({ ok: true });
      return okList([{ ...NOTE, locked: true, version: 3 }]);
    });
    const st = h.open(CONV_ON, { notes: [NOTE] });
    h.fn.notesViewerOpen(NOTE);
    await h.fn.notesViewerPatch({ locked: true });
    const patch = h.calls.find((c) => c.opts.method === 'PATCH')!;
    assert.deepEqual(JSON.parse(patch.opts.body), { version: 2, locked: true });
    assert.equal(st.viewer.note.version, 3);
    h.calls.length = 0;
    await h.fn.notesViewerDelete();
    assert.equal(h.calls[0].opts.method, 'DELETE');
    assert.equal(st.viewer, null);
  });

  it('editor: the lock checkbox starts from the note and a change is sent in the PATCH (only when changed)', async () => {
    const h = makeHarness((path, opts) => (opts.method === 'PATCH' ? Promise.resolve({ ok: true, note: { ...NOTE, locked: true, version: 3 } }) : okList([{ ...NOTE, locked: true, version: 3 }])));
    const st = h.open(CONV_ON, { notes: [NOTE] });
    h.fn.openNoteEditor(CONV_ON, { note: NOTE });
    const cb = findAll(st.bodyEl, (x) => x.tag === 'input' && x.attrs.type === 'checkbox')[0]!;
    assert.equal(cb.attrs.checked, null, 'unlocked note: unchecked');
    cb.attrs.onchange({ target: { checked: true } });
    await h.fn.notesEditorSave();
    assert.deepEqual(JSON.parse(h.calls.find((c) => c.opts.method === 'PATCH')!.opts.body), { version: 2, locked: true });
    assert.ok(st.viewer && st.viewer.note.locked === true, 'Save returns to the read view with the saved note');
    // unchanged text and lock: no PATCH at all
    h.calls.length = 0;
    h.fn.openNoteEditor(CONV_ON, { note: NOTE });
    await h.fn.notesEditorSave();
    assert.equal(h.calls.filter((c) => c.opts.method === 'PATCH').length, 0);
  });

  it('the Add row lock toggle is sent in the create body, then resets', async () => {
    const h = makeHarness((path, opts) => (opts.method === 'POST' ? Promise.resolve({ ok: true, note: NOTE }) : okList()));
    const st = h.open(CONV_ON, { notes: [] });
    const foot = h.fn.notesAddFoot(st);
    const toggle = byLabel({ children: foot }, 'Lock this note')[0]!;
    assert.equal(toggle.attrs['aria-pressed'], 'false');
    toggle.attrs.onclick();
    assert.equal(st.addLocked, true);
    st.addText = 'keep this safe';
    await h.fn.notesAddSave();
    const post = h.calls.find((c) => c.opts.method === 'POST')!;
    assert.deepEqual(JSON.parse(post.opts.body), { text: 'keep this safe', from: 'typed', locked: true });
    assert.equal(st.addLocked, false);
    st.addText = 'plain';
    h.calls.length = 0;
    await h.fn.notesAddSave();
    assert.deepEqual(JSON.parse(h.calls.find((c) => c.opts.method === 'POST')!.opts.body), { text: 'plain', from: 'typed' });
  });
});

describe('note text is formatted by its content', () => {
  const inList = (text: string) => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [{ ...NOTE, text }] });
    return findAll({ children: h.fn.notesListView(st) }, (x) => x.attrs.class === 'notes-text')[0]!;
  };
  const inViewer = (text: string) => {
    const h = makeHarness(idle);
    h.open(CONV_ON, { notes: [{ ...NOTE, text }] });
    h.fn.notesViewerOpen({ ...NOTE, text });
    return findAll(h.state().bodyEl, (x) => x.attrs.class === 'notes-viewer-text')[0]!;
  };
  const lists = (n: any) => findAll(n, (x) => x.tag === 'ul' || x.tag === 'ol');
  const items = (n: any) => findAll(n, (x) => x.tag === 'li').map((x) => textOf(x).trim());
  const paras = (n: any) => findAll(n, (x) => x.tag === 'p').map((x) => textOf(x).trim());

  it('a bold label followed by "- " lines renders as label + a real list, in the list view and the viewer', () => {
    for (const view of [inList, inViewer]) {
      const body = view('**Open:** x\n- a\n- b');
      assert.equal(lists(body).length, 1);
      assert.deepEqual(items(body), ['a', 'b']);
      assert.deepEqual(findAll(body, (x) => x.tag === 'strong').map(textOf), ['Open:']);
      assert.doesNotMatch(textOf(body), /\*\*|- a/);
    }
  });

  it('a plain one-line note is one paragraph with no list element', () => {
    for (const view of [inList, inViewer]) {
      const body = view('Window: 45 days');
      assert.equal(lists(body).length, 0);
      assert.deepEqual(paras(body), ['Window: 45 days']);
    }
  });

  it('an HTML-looking or raw-html block renders as text, never HTML, also behind a label or heading', () => {
    const raw = ':::raw-html\n<img src=x onerror=alert(1)>\n:::';
    for (const text of [raw, 'Label:\n' + raw, '# Head\n' + raw, '| a | b |\n|---|---|\n| 1 | 2 |\n' + raw, '---\ndraft\n---', ':::img shot.png']) {
      for (const view of [inList, inViewer]) {
        const body = view(text);
        assert.equal(findAll(body, (x) => ['iframe', 'img', 'script'].includes(x.tag)).length, 0, text);
        assert.equal(findAll(body, (x) => /answer-(raw|draft|inline)/.test(String(x.attrs.class || ''))).length, 0, text);
        if (text.includes('<img')) assert.match(textOf(body), /:::raw-html[\s\S]*<img src=x onerror=alert\(1\)>/);
        else assert.match(textOf(body), text.startsWith('---') ? /---[\s\S]*draft/ : /:::img shot\.png/);
      }
    }
  });

  it('a closing line after the bullets is its own paragraph, blank lines separate, links stay clickable', () => {
    const body = inViewer('**Plan:** test\n- one\n- two\n  continued\nIf it wins, add it.\n\n**Doc:** https://x.example/a');
    assert.deepEqual(items(body), ['one', 'two  continued']);
    assert.ok(paras(body).includes('If it wins, add it.'));
    assert.equal(findAll(body, (x) => x.tag === 'a')[0]!.attrs.href, 'https://x.example/a');
  });

  it('numbered steps, a "Label:" lead and a fenced block keep their shapes', () => {
    const steps = inViewer('**Steps**\n1) build\n2) ship');
    assert.equal(findAll(steps, (x) => x.tag === 'ol').length, 1);
    assert.deepEqual(items(steps), ['build', 'ship']);
    const labelled = inViewer('Options:\n- a\n- b');
    assert.deepEqual(items(labelled), ['a', 'b']);
    const code = inViewer('Run:\n```\n- not a list\n\nsecond\n```');
    assert.equal(textOf(findAll(code, (x) => x.tag === 'pre')[0]), '- not a list\n\nsecond');
    assert.equal(lists(code).length, 0);
  });

  it('a number in mid-sentence never makes a list, so no figure drops off a plain note', () => {
    for (const text of ['Delivery date: 12. Final budget: 40. Signed off.', 'Ship it. - Ravi. - Asha.']) {
      const body = inViewer(text);
      assert.equal(lists(body).length, 0, text);
      assert.deepEqual(paras(body), [text]);
    }
    const mixed = inViewer('**Plan:** order\n1. Order qty: 40. Review after.\n2. Ship');
    assert.deepEqual(items(mixed), ['Order qty: 40. Review after.', 'Ship']);
  });

  it('numbered steps keep their own numbers and their indented sub-lines', () => {
    const values = (n: any) => findAll(n, (x) => x.tag === 'li').map((x) => String(x.attrs.value));
    assert.deepEqual(values(inViewer('**Next:**\n3. test\n4. ship')), ['3', '4']);
    assert.deepEqual(values(inViewer('1) a\n2) b\nThen stop.\n3) c\n4) d')), ['1', '2', '3', '4']);
    assert.deepEqual(values(inViewer('2.\n3. a\n4. b')), ['3', '4']); // a bare "2." is not an item
    assert.deepEqual(items(inViewer('1. a\n  - s1\n  - s2\n2. b')), ['a  - s1  - s2', 'b']);
  });

  it('inline triple backticks at the start of a line stay text, never an opening fence', () => {
    const body = inViewer('```npm test``` must pass\nsecond line');
    assert.equal(findAll(body, (x) => x.tag === 'pre').length, 0);
    assert.match(textOf(body), /npm test``` must pass[\s\S]*second line/);
    assert.equal(textOf(findAll(inViewer('```bash\nnpm test\n```'), (x) => x.tag === 'pre')[0]), 'npm test');
  });
});

// ---------------------------------------------------------------------------
// Notes search (2026-12-02): the Notes-tab search field (this conversation only,
// filtered on the client) and the archive "In notes" section (its own renderer).
// ---------------------------------------------------------------------------

describe('notes search (Notes tab and archive)', () => {
  const N1 = { ...NOTE, id: 'cn-111111111111', text: 'Budget for March is 3000', updated_at: '2026-11-30T10:00:00Z' };
  const N2 = { ...NOTE, id: 'cn-222222222222', text: '**Plan:** book flights', source: 'you' };
  const N3 = { ...NOTE, id: 'cn-333333333333', text: 'march BUDGET sign-off', pinned: true };
  const searchField = (nodes: any[]) => findAll({ children: nodes }, (x) => x.tag === 'input' && x.attrs.type === 'search');
  const toggleBtn = (st: any, h: Harness) => findAll({ children: h.fn.notesSheetChildren(st) }, (x) => String(x.attrs.class || '').includes('notes-search-toggle'));
  const openSearch = (st: any, h: Harness) => { toggleBtn(st, h)[0]!.attrs.onclick(); };
  const notesTexts = (nodes: any[]) => findAll({ children: nodes }, (x) => String(x.attrs.class || '').split(' ').includes('notes-text')).map(textOf);

  it('US1 collapsed: the Notes tab has NO search field and NO scope control; only a header magnifier (Notes tab only); tapping it opens ONE compact row (field + close, no scope control)', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [N1, N2] });
    const closed = h.fn.notesListView(st);
    assert.equal(searchField(closed).length, 0, 'no field until asked for');
    assert.equal(findAll({ children: closed }, (x) => String(x.attrs.class || '').includes('notes-scope')).length, 0, 'no scope control either');
    assert.equal(byText({ children: closed }, 'This conversation').length + byText({ children: closed }, 'All conversations').length, 0);
    const mag = toggleBtn(st, h);
    assert.equal(mag.length, 1, 'one magnifier in the header');
    assert.equal(mag[0]!.attrs['aria-label'], 'Search notes');
    assert.equal(mag[0]!.attrs.title, 'Search notes');
    assert.equal(mag[0]!.attrs['aria-expanded'], 'false');
    const ask = h.open(CONV_ON, { notes: [N1], tab: 'ask' });
    assert.equal(toggleBtn(ask, h).length, 0, 'no magnifier on the Ask tab');
    const st2 = h.open(CONV_ON, { notes: [N1, N2] });
    openSearch(st2, h);
    assert.equal(st2.search.open, true);
    assert.equal(toggleBtn(st2, h)[0]!.attrs['aria-expanded'], 'true');
    const nodes = h.fn.notesListView(st2);
    const rows = findAll({ children: nodes }, (x) => x.attrs.class === 'notes-search');
    assert.equal(rows.length, 1, 'exactly one row');
    assert.equal(searchField([rows[0]]).length, 1);
    assert.equal(findAll(rows[0], (x) => x.tag === 'button').length, 1, 'the close button is the ONLY button in the row');
    assert.equal(findAll(rows[0], (x) => String(x.attrs.class || '').includes('notes-scope')).length, 0, 'no scope control');
    assert.doesNotMatch(allTexts([rows[0]]), /This chat|All/, 'no scope wording in the row');
    assert.equal(findAll(rows[0], (x) => x.tag === 'button' && x.attrs['aria-label'] === 'Close search').length, 1);
    assert.equal(searchField(nodes)[0]!.attrs.placeholder, 'Search notes');
    // opening with no notes at all still shows the row (it was asked for)
    const empty = h.open(CONV_ON, { notes: [] });
    openSearch(empty, h);
    assert.equal(searchField(h.fn.notesListView(empty)).length, 1);
  });

  it('US1b typing filters this conversation locally (no request); close collapses, clears the query and brings the full list back', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [N1, N2, N3] });
    openSearch(st, h);
    h.fn.notesSearchSet(st, 'flights');
    assert.equal(notesTexts(h.fn.notesListView(st)).length, 1);
    const bar = h.fn.notesListView(st)[0];
    assert.equal(h.calls.length, 0, 'no /notes request');
    assert.equal(h.timers.length, 0, 'no debounce timer');
    const close = findAll(bar, (x) => x.attrs['aria-label'] === 'Close search')[0]!;
    close.attrs.onclick();
    assert.equal(st.search.open, false);
    assert.equal(st.search.q, '');
    const after = h.fn.notesListView(st);
    assert.equal(searchField(after).length, 0, 'row gone');
    assert.equal(notesTexts(after).length, 3, 'full list restored');
    // the magnifier toggles it too
    openSearch(st, h); assert.equal(st.search.open, true);
    openSearch(st, h); assert.equal(st.search.open, false);
  });

  it('US1c switching to the Ask tab collapses and clears an open search', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [N1, N2] });
    openSearch(st, h);
    h.fn.notesSearchSet(st, 'budget');
    const askTab = byText({ children: h.fn.notesSheetChildren(st) }, 'Ask')[0]!;
    askTab.attrs.onclick();
    assert.equal(st.search.open, false);
    assert.equal(st.search.q, '');
  });

  // Voice search (2026-12-02): the mic in the search row, built from the app's recorder.
  const recStub = () => {
    const cap: any = { calls: 0 };
    const fn = (key: string, title: string, onT: AnyFn, onC: AnyFn) => {
      cap.calls++; cap.key = key; cap.title = title; cap.onT = onT; cap.onC = onC;
      cap.status = makeNode('span', {}, []);
      cap.btn = makeNode('button', { 'aria-label': title, class: 'mic-btn mic-btn-inline wizard-rec' }, []);
      return { btn: cap.btn, status: cap.status };
    };
    return { cap, fn };
  };
  const voiceBtn = (st: any) => findAll(st.search.bar, (x) => x.tag === 'button' && x.attrs['aria-label'] === 'Search by voice');

  it('VS1 the open search row carries a "Search by voice" mic between the field and the close; the row stays one row (no status node)', () => {
    const h = makeHarness(idle);
    const r = recStub(); h.setRec(r.fn);
    const st = h.open(CONV_ON, { notes: [N1, N2, N3] });
    openSearch(st, h);
    assert.equal(voiceBtn(st).length, 1, 'mic button in the row');
    assert.equal(r.cap.key, 'notes-search');
    const kids = st.search.bar.children;
    assert.equal(kids[0].tag, 'input');
    assert.equal(kids[1], r.cap.btn, 'mic sits right after the field');
    assert.equal(kids[2].attrs['aria-label'], 'Close search');
    assert.equal(kids.length, 3, 'no status element: one row');
    assert.equal(r.cap.calls, 1, 'built once with the bar');
    h.fn.notesSearchSet(st, 'x'); // a repaint must not rebuild the bar or the mic
    assert.equal(r.cap.calls, 1);
  });

  it('VS2 a transcript "Budget." replaces the search text, fills the live field, filters, and focuses the field', () => {
    const h = makeHarness(idle);
    const r = recStub(); h.setRec(r.fn);
    const st = h.open(CONV_ON, { notes: [N1, N2, N3] });
    openSearch(st, h);
    h.fn.notesSearchSet(st, 'flights');
    let focused = 0; st.search.input.focus = () => { focused++; };
    r.cap.onT('  Budget.  ');
    assert.equal(st.search.input.value, 'Budget');
    assert.equal(st.search.q, 'Budget');
    assert.equal(notesTexts(h.fn.notesListView(st)).length, 2, 'the two budget notes remain');
    assert.ok(focused >= 1, 'field focused');
    r.cap.onT('?!  ');
    assert.equal(st.search.q, 'Budget', 'punctuation-only transcript changes nothing');
    r.cap.onT('  march,   budget; ');
    assert.equal(st.search.input.value, 'march, budget', 'edges stripped, whitespace collapsed');
  });

  it('VS3 a transcript arriving after the row was closed is dropped silently (does not reopen)', () => {
    const h = makeHarness(idle);
    const r = recStub(); h.setRec(r.fn);
    const st = h.open(CONV_ON, { notes: [N1, N2, N3] });
    openSearch(st, h);
    const onT = r.cap.onT;
    findAll(st.search.bar, (x) => x.attrs['aria-label'] === 'Close search')[0]!.attrs.onclick();
    onT('Budget');
    assert.equal(st.search.open, false);
    assert.equal(st.search.q, '');
    assert.equal(notesTexts(h.fn.notesListView(st)).length, 3);
  });

  it('VS4 closing the search (x, magnifier, Ask tab) while a take is live stops it without keeping the audio', () => {
    for (const how of ['x', 'magnifier', 'ask']) {
      const h = makeHarness(idle);
      const r = recStub(); h.setRec(r.fn);
      const st = h.open(CONV_ON, { notes: [N1, N2] });
      openSearch(st, h);
      let stopped = 0;
      const entry: any = { rec: { stop() { stopped++; } }, chunks: [1], resolveDone() {} };
      h.stepRecActive.set('notes-search', entry);
      if (how === 'x') findAll(st.search.bar, (x) => x.attrs['aria-label'] === 'Close search')[0]!.attrs.onclick();
      else if (how === 'magnifier') openSearch(st, h);
      else byText({ children: h.fn.notesSheetChildren(st) }, 'Ask')[0]!.attrs.onclick();
      assert.equal(stopped, 1, `take stopped on ${how}`);
      assert.equal(entry.discard, true, `take marked to discard on ${how}`);
    }
  });

  it('VS6 closing the search (x, panel close) while the microphone is still opening marks the attempt cancelled, so it drops its stream instead of recording', () => {
    for (const how of ['x', 'panel']) {
      const h = makeHarness(idle);
      const r = recStub(); h.setRec(r.fn);
      const st = h.open(CONV_ON, { notes: [N1, N2] });
      openSearch(st, h);
      const surface: any = { opening: true, cancelOpen: false };
      h.stepRecSurface.set('notes-search', surface); // the permission prompt is up: no live take yet
      if (how === 'x') findAll(st.search.bar, (e) => e.attrs['aria-label'] === 'Close search')[0]!.attrs.onclick();
      else h.fn.closeNotesPanel();
      assert.equal(surface.cancelOpen, true, `opening attempt cancelled on ${how}`);
    }
    const h2 = makeHarness(idle);
    h2.fn.stepRecorderCancel('notes-search'); // nothing opening, nothing live: no-op, no throw
  });

  it('VS7 a recorder notice rides the field placeholder and the next mic tap clears it', () => {
    const h = makeHarness(idle);
    const r = recStub(); h.setRec(r.fn);
    const st = h.open(CONV_ON, { notes: [N1] });
    openSearch(st, h);
    assert.equal(st.search.input.attrs.placeholder, 'Search notes');
    r.cap.status.textContent = 'Microphone unavailable.';
    r.cap.onC();
    assert.equal(st.search.input.placeholder, 'Microphone unavailable.', 'notice shown as the placeholder (no extra row)');
    r.cap.status.textContent = '';
    r.cap.btn._on_click(); // next tap: the stale notice goes before the new attempt
    assert.equal(st.search.input.placeholder, 'Search notes');
  });

  it('VS5 no recorder support (stepRecorderControls null): the row is just field + close', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [N1] });
    openSearch(st, h);
    assert.equal(voiceBtn(st).length, 0);
    assert.equal(st.search.bar.children.length, 2);
  });

  it('US1d every close path returns focus to the header magnifier (the row, and the focused field with it, is gone); the Ask-tab switch does not', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [N1, N2] });
    toggleBtn(st, h); // builds the header once; st.searchBtn is THE magnifier from here on
    let focused = 0;
    st.searchBtn.focus = () => { focused += 1; };
    const closeBtn = () => findAll(h.fn.notesListView(st)[0], (x) => x.attrs['aria-label'] === 'Close search')[0]!;
    st.searchBtn.attrs.onclick();
    assert.equal(st.search.open, true);
    assert.equal(focused, 0, 'opening focuses the field, not the magnifier');
    st.searchBtn.attrs.onclick();
    assert.equal(focused, 1, 'the magnifier closing the row keeps focus on itself');
    st.searchBtn.attrs.onclick();
    closeBtn().attrs.onclick();
    assert.equal(st.search.open, false);
    assert.equal(focused, 2, '× returns focus to the magnifier');
    st.searchBtn.attrs.onclick();
    byText({ children: h.fn.notesSheetChildren(st) }, 'Ask')[0]!.attrs.onclick();
    assert.equal(focused, 2, 'the Ask-tab switch does not focus the magnifier it is about to remove');
  });

  it('US1f while the note editor is open the magnifier does nothing: no hidden open state, no repaint of the editor, no focus grab', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [N1, N2], editor: { id: N1.id, text: 'draft', version: 2 } });
    toggleBtn(st, h);
    let focused = 0;
    st.searchBtn.focus = () => { focused += 1; };
    st.searchBtn.attrs.onclick();
    assert.ok(!st.search || st.search.open === false, 'the search did not silently open behind the editor');
    assert.equal(st.searchBtn.attrs['aria-expanded'], 'false');
    assert.equal(focused, 0);
  });

  it('US1e Escape anywhere INSIDE the open row (field, close) clears the text, then collapses the row; the panel stays open until a further Escape', () => {
    const h = makeHarness(idle);
    h.fn.openNotesSheet(CONV_ON, 'notes');
    const st = h.state();
    st.notes = [N1, N2];
    const keydown = h.docHooks.handlers[0];
    const press = (target: any) => { let prevented = false; keydown({ key: 'Escape', target, preventDefault() { prevented = true; } }); return prevented; };
    openSearch(st, h);
    const bar = h.fn.notesListView(st)[0];
    // a real DOM node answers contains(); the stub tree answers by walking its children
    (bar as any).contains = (t: any) => t === bar || findAll(bar, (x) => x === t).length > 0;
    const field = searchField([bar])[0]!;
    h.fn.notesSearchSet(st, 'budget');
    press(field);
    assert.equal(st.search.q, '', 'first Escape clears the text');
    assert.equal(st.search.open, true);
    assert.equal(h.fn.notesSheetOpen(), true);
    press(field);
    assert.equal(st.search.open, false, 'second Escape collapses the row');
    assert.equal(h.fn.notesSheetOpen(), true, 'the panel is still open');
    press(null);
    assert.equal(h.fn.notesSheetOpen(), false, 'a further Escape closes the panel');
  });

  it('US2 the search filters st.notes locally (AND, any case), says "No notes match.", and clearing restores the list — no network', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [N1, N2, N3] });
    openSearch(st, h);
    h.fn.notesSearchSet(st, 'MARCH budget');
    const hit = notesTexts(h.fn.notesListView(st));
    assert.equal(hit.length, 2);
    assert.ok(hit.every((t: string) => /march/i.test(t) && /budget/i.test(t)), hit.join('|'));
    assert.ok(!hit.some((t: string) => /flights/.test(t)));
    h.fn.notesSearchSet(st, 'zzz');
    const none = h.fn.notesListView(st);
    assert.match(allTexts(none), /No notes match\./);
    assert.equal(notesTexts(none).length, 0);
    assert.equal(searchField(none).length, 1, 'the field stays while a query is typed');
    h.fn.notesSearchSet(st, '');
    assert.equal(notesTexts(h.fn.notesListView(st)).length, 3);
    assert.equal(h.calls.length, 0, 'local scope never calls the API');
    assert.equal(h.timers.length, 0);
  });

  it('US5 tapping an archive "In notes" hit navigates to that conversation and the panel opens on that note after it renders; a hit in the open conversation opens the viewer', () => {
    const h = makeHarness(idle);
    h.open(CONV_ON, { notes: [N1] });
    const nodes = h.fn.notesSearchResults([
      { conversation_id: CONV_ON.conversation_id, conversation_title: 'Trip', note: N1 },
      { conversation_id: 'vi-bbbbbbbbbbbb', conversation_title: 'Taxes', note: N3 },
    ], { clamp: true });
    const cards = findAll({ children: nodes }, (x) => x.attrs.role === 'button' && String(x.attrs.class || '').includes('notes-item-main'));
    assert.equal(cards.length, 2);
    cards[0]!.attrs.onclick({ target: { closest: () => null } });
    assert.equal(h.state().viewer && h.state().viewer.note.id, N1.id, 'a current-conversation hit opens the viewer');
    assert.deepEqual(h.navCalls, []);
    cards[1]!.attrs.onclick({ target: { closest: () => null } });
    assert.deepEqual(h.navCalls, [['conversation', 'vi-bbbbbbbbbbbb']]);
    assert.equal(h.appState.notesJump.convId, 'vi-bbbbbbbbbbbb');
    // The target conversation renders: the jump is consumed once and opens the panel on the note.
    const conv2 = { conversation_id: 'vi-bbbbbbbbbbbb', notes: { count: 1, state: 'ready', updated_at: null } };
    assert.equal(h.fn.notesJumpConsume(CONV_ON), false, 'another conversation never consumes it');
    assert.ok(h.appState.notesJump);
    assert.equal(h.fn.notesJumpConsume(conv2), true);
    assert.equal(h.appState.notesJump, null);
    assert.equal(h.state().convId, 'vi-bbbbbbbbbbbb');
    assert.equal(h.state().viewer.note.id, N3.id, 'the panel opens on the tapped note');
  });

  it('US7 the open search bar is ONE node: typing and repaints never rebuild it or move the field (focus/IME survive), never a request', () => {
    const h = makeHarness(idle);
    const st = h.open(CONV_ON, { notes: [N1, N2] });
    openSearch(st, h);
    const bar = h.fn.notesListView(st)[0];
    const field = searchField([bar])[0];
    assert.ok(field);
    h.fn.notesSearchSet(st, 'budget');
    const again = h.fn.notesListView(st)[0];
    assert.equal(again, bar, 'the same bar node after typing');
    assert.equal(searchField([again])[0], field, 'the same field inside it');
    assert.equal(h.calls.length, 0, 'typing sent no request');
  });

  it('US8 a NEW archive search never shows the previous query\'s "In notes" hits while it loads', async () => {
    const hit = { conversation_id: 'vi-bbbbbbbbbbbb', conversation_title: 'Taxes', note: N3 };
    let release: (v: any) => void = () => {};
    let n = 0;
    const h = makeHarness(async (path) => {
      if (path.startsWith('/notes?')) { n += 1; return n === 1 ? { ok: true, q: 'budget', results: [hit] } : new Promise((r) => { release = r; }); }
      return { ok: true, conversations: [{ conversation_id: 'vi-dddddddddddd', updated_at: '2026-11-30T10:00:00Z' }], total: 1 };
    });
    h.appState.archive = { rows: [], total: 0, loading: true, error: null, q: 'budget' };
    await h.fn.loadArchivePage();
    assert.match(allTexts(h.archiveEl.children), /In notes/);
    // submitArchiveSearch's reset, then the new load: its first paint is "Loading…" with no stale notes section.
    Object.assign(h.appState.archive, { q: 'flights', rows: [], total: 0, loading: true, error: null });
    const p = h.fn.loadArchivePage();
    const loading = allTexts(h.archiveEl.children);
    assert.match(loading, /Loading/);
    assert.doesNotMatch(loading, /In notes|march BUDGET/, 'stale hits from "budget" painted under "flights"');
    release({ ok: true, q: 'flights', results: [] });
    await p;
    assert.doesNotMatch(allTexts(h.archiveEl.children), /In notes/);
  });

  it('US6 the archive search renders an "In notes" section above the rows through the SAME renderer; hidden on error or no hit', async () => {
    const hit = { conversation_id: 'vi-bbbbbbbbbbbb', conversation_title: 'Taxes', note: N3 };
    const make = (notesReply: () => Promise<any>) => makeHarness(async (path) => {
      if (path.startsWith('/notes?')) return notesReply();
      return { ok: true, conversations: [{ conversation_id: 'vi-dddddddddddd', updated_at: '2026-11-30T10:00:00Z' }], total: 1 };
    });
    const h = make(async () => ({ ok: true, q: 'budget', results: [hit] }));
    h.appState.archive = { rows: [], total: 0, loading: true, error: null, q: 'budget' };
    await h.fn.loadArchivePage();
    assert.ok(h.calls.some((c) => c.path === '/notes?q=budget&limit=20'), h.calls.map((c) => c.path).join(','));
    const text = allTexts(h.archiveEl.children);
    assert.match(text, /In notes/);
    assert.match(text, /Taxes/);
    assert.match(text, /march BUDGET sign-off/);
    assert.ok(text.indexOf('In notes') < text.indexOf('ROW:vi-dddddddddddd'), 'section sits above the conversation rows');
    const viaShared = findAll({ children: h.fn.notesSearchResults([hit], { clamp: true }) }, (x) => String(x.attrs.class || '').includes('notes-item-main'));
    assert.equal(viaShared.length, 1, 'the shared renderer produces the card');
    const bad = make(async () => { throw new FakeApiError(500, 'boom'); });
    bad.appState.archive = { rows: [], total: 0, loading: true, error: null, q: 'budget' };
    await bad.fn.loadArchivePage();
    const t2 = allTexts(bad.archiveEl.children);
    assert.doesNotMatch(t2, /In notes/);
    assert.match(t2, /ROW:vi-dddddddddddd/, 'a notes error never breaks the conversation results');
    const none = make(async () => ({ ok: true, q: 'budget', results: [] }));
    none.appState.archive = { rows: [], total: 0, loading: true, error: null, q: 'budget' };
    await none.fn.loadArchivePage();
    assert.doesNotMatch(allTexts(none.archiveEl.children), /In notes/);
    const plain = make(async () => ({ ok: true, results: [hit] }));
    plain.appState.archive = { rows: [], total: 0, loading: true, error: null, q: null };
    await plain.fn.loadArchivePage();
    assert.ok(!plain.calls.some((c) => c.path.startsWith('/notes?')), 'no query: no notes call');
  });
});
