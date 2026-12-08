/**
 * Cursor-style composer + quote a note into a message (2026-11-30).
 *
 * Executes the REAL functions sliced out of public/app.js (the slice-execute
 * idiom of thread-notes-ui.test.ts) against a stub `h` that builds a plain
 * tree, so every assertion reads what the operator would see: the pill labels
 * and hints, whether a paste was taken over, where the parts row sits, what a
 * quote serialises to, and which controls exist for which composer.
 *
 * Can-fail proofs (recorded in the build REPORT): threshold 0 makes (a) fail,
 * dropping the "> " prefix makes (d) fail.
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

function sliceFunction(name: string): string {
  const plain = APP_SRC.indexOf(`\nfunction ${name}(`);
  const asyncAt = APP_SRC.indexOf(`\nasync function ${name}(`);
  const at = plain !== -1 ? plain : asyncAt;
  assert.notEqual(at, -1, `function ${name} not found in public/app.js`);
  const end = APP_SRC.indexOf('\n}', at + 1);
  assert.notEqual(end, -1, `function ${name} has no closing brace`);
  return APP_SRC.slice(at + 1, end + 2);
}

function sliceConst(name: string): string {
  const m = new RegExp(`\\nconst ${name} = [^\\n]*;`).exec(APP_SRC);
  assert.ok(m, `const ${name} not found in public/app.js`);
  return m![0];
}

/** Stub tree builder: what `h` returns in the sandbox. */
function makeNode(tag: string, attrs: Record<string, any> | null, children: any[]): any {
  const node: any = {
    tag, attrs: attrs || {}, children: [], value: '', hidden: !!(attrs && attrs.hidden === true),
    style: {}, scrollHeight: 44, listeners: {} as Record<string, AnyFn>,
    addEventListener(ev: string, fn: AnyFn) { this.listeners[ev] = fn; },
    append(...k: any[]) { this.children.push(...k.flat(Infinity)); },
    replaceChildren(...k: any[]) { this.children = k.flat(Infinity); },
    setAttribute(k: string, v: any) { this.attrs[k] = v; },
    focus() {}, setSelectionRange() {}, remove() { this.removed = true; },
    click() { const fn = this.attrs.onclick || this.listeners.click; if (fn) return fn({ stopPropagation() {} }); },
  };
  node.children = children.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false);
  return node;
}

function textOf(n: any): string {
  if (n === null || n === undefined || n === false) return '';
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  return (n.children || []).map(textOf).join(' ').replace(/\s+/g, ' ').trim();
}
function findAll(n: any, pred: (x: any) => boolean, out: any[] = []): any[] {
  if (!n || typeof n !== 'object') return out;
  if (n.attrs && pred(n)) out.push(n);
  for (const c of n.children || []) findAll(c, pred, out);
  return out;
}
const hasClass = (n: any, cls: string) => String(n.attrs.class || '').split(/\s+/).includes(cls);
const byClass = (root: any, cls: string) => findAll(root, (x) => hasClass(x, cls));
const byLabel = (root: any, label: string) => findAll(root, (x) => x.attrs['aria-label'] === label);

const FUNCS = [
  'composerPasteIsInline', 'composerCountHint', 'composerLooksLikeCode', 'composerPartInfo', 'composerQuoteText',
  'composerPartsText', 'openComposer',
];

interface Sandbox {
  fn: Record<string, AnyFn>;
  state: any;
  body: any[];
  apiCalls: string[];
  previews: any[];
  sheet: () => any;
}

function makeSandbox(notesResponse?: any): Sandbox {
  const apiCalls: string[] = [];
  const previews: any[] = [];
  const body: any[] = [];
  const stubs = `
    const h = (tag, attrs, ...children) => makeNode(tag, attrs, children);
    const icon = (name) => () => ({ tag: 'svg', attrs: { 'data-icon': name }, children: [] });
    const strokeIcon = (size, tone, paths) => ({ tag: 'svg', attrs: { 'data-icon': 'stroke' }, children: [] });
    const micMark = icon('mic'), stopIcon = icon('stop'), crossIcon = icon('cross'), playIcon = icon('play');
    const imageIcon = icon('image'), docIcon = icon('doc'), keyboardIcon = icon('keyboard');
    const notesIcon = icon('notes'), checkIcon = icon('check');
    const attachmentGlyph = icon('file');
    const fmtBytes = (n) => n + ' B';
    const annFmtSecs = (n) => n + 's';
    const ANN_VOICE_SLOT_PREFIX = '[Voice note ', ANN_VOICE_SLOT_SUFFIX = ']';
    const annOrdinalWord = (n) => String(n);
    const state = { view: 'list', conversationId: null, capture: null, composer: null };
    let composerUi = null, sheetEl = null, sheetTrigger = null, takePreviewAudio = null;
    const document = { activeElement: null, body: { append: (...a) => body.push(...a) } };
    const closeSheet = () => { sheetEl = null; };
    const showNotice = () => {};
    const stopTakePreview = () => {};
    const stopCapture = () => {};
    const startCapture = () => {};
    const openTextPreview = (item, onEdit) => previews.push({ item, onEdit });
    const makeAttachmentStaging = () => ({ row: { children: [] }, openMediaPicker() {}, openFilePicker() {} });
    const steerableConversation = () => false;
    const followupsOn = () => false;
    const followupBusy = () => false;
    const conversationLines = (c) => ({ title: 'Conversation ' + c.conversation_id });
    const composerModelChip = () => h('button', { class: 'composer-model-chip' }, 'Auto');
    const composerPromptChip = () => null;
    const composerSteerChip = () => h('button', {}, 'Auto');
    const openIntentMenu = () => {};
    const recordingStopLabels = () => ({ stop: 'Stop' });
    const sendButtonLabel = () => 'Send';
    const intentButtonLabel = () => 'Send';
    const replySteerMode = () => undefined;
    const createTask = async () => ({});
    const stitchAnnotationsToWav = async () => null;
    const refreshConversation = async () => {};
    const trackSteer = () => {};
    const pollRoute = () => {};
    const runningTaskAgeMs = () => null;
    const openRedirectConfirmSheet = () => {};
    const STEER_REDIRECT_CONFIRM_MIN_MS = 1;
    const notesFeatureOn = (conv) => !!(conv && conv.notes && typeof conv.notes.count === 'number');
    const notesApiPath = (id, tail) => '/conversations/' + id + '/' + tail;
    const api = async (path) => { apiCalls.push(path); return notesResponse; };
    const relativeTime = () => '5 min ago';
    const textLinesIcon = icon('lines'), notesGlyph = icon('notes-glyph');
  `;
  const consts = sliceConst('COMPOSER_PASTE_INLINE_MAX');
  const src = stubs + '\n' + consts + '\n' + FUNCS.map(sliceFunction).join('\n') + `
    return { fn: { ${FUNCS.join(', ')} }, state, sheet: () => sheetEl, ui: () => composerUi };`;
  const factory = new Function('makeNode', 'apiCalls', 'previews', 'body', 'notesResponse', src);
  const made = factory(makeNode, apiCalls, previews, body, notesResponse) as any;
  return { fn: made.fn, state: made.state, body, apiCalls, previews, sheet: () => body[body.length - 1] };
}

const CONV_ON = { conversation_id: 'vi-aaaaaaaaaaaa', latest_task_id: 'vi-t1', notes: { count: 2, state: 'ready', updated_at: null } };
const CONV_OFF = { conversation_id: 'vi-aaaaaaaaaaaa', latest_task_id: 'vi-t1' };
const NOTE = { id: 'cn-aaaaaaaaaaaa', text: 'Window: 45 days\nTwo control stores', pinned: false, version: 1 };
const NOTE_PINNED = { id: 'cn-bbbbbbbbbbbb', text: 'Pinned decision: launch Friday', pinned: true, version: 1 };

function paste(sb: Sandbox, text: string) {
  const field = byClass(sb.sheet(), 'composer-field')[0];
  assert.ok(field, 'composer field exists');
  let prevented = false;
  field.listeners.paste({
    clipboardData: { getData: () => text },
    preventDefault() { prevented = true; },
  });
  return prevented;
}
const pills = (sb: Sandbox) => byClass(byClass(sb.sheet(), 'composer-items')[0], 'composer-pill');
const flush = () => new Promise((r) => setImmediate(r));

describe('(a) short single-line paste stays in the field (Cursor rule)', () => {
  it('a one-line paste of at most 120 chars is not prevented and creates no part', () => {
    const sb = makeSandbox();
    sb.fn.openComposer({});
    assert.equal(paste(sb, 'just a short sentence'), false, 'default paste untouched');
    assert.equal(sb.state.composer.items.length, 0);
    assert.equal(pills(sb).length, 0);
    assert.equal(paste(sb, 'x'.repeat(120)), false, '120 chars is still inline');
    assert.equal(paste(sb, 'x'.repeat(121)), true, '121 chars becomes a pill');
  });
});

describe('(b) a bulk paste becomes a labelled pill', () => {
  it('multi-line text is "Pasted text" with "3 lines"', () => {
    const sb = makeSandbox();
    sb.fn.openComposer({});
    assert.equal(paste(sb, 'first line\nsecond line\nthird line'), true);
    assert.equal(sb.state.composer.items.length, 1);
    const [pill] = pills(sb);
    assert.equal(textOf(byClass(pill, 'composer-pill-label')[0]), 'Pasted text');
    assert.equal(textOf(byClass(pill, 'composer-pill-hint')[0]), '3 lines');
  });
  it('code-looking text is "Pasted code"; a long one-liner says N chars, 1.2k style from 1000', () => {
    const sb = makeSandbox();
    sb.fn.openComposer({});
    paste(sb, 'function add(a, b) {\n  return a + b;\n}');
    paste(sb, 'y'.repeat(1234));
    paste(sb, 'z'.repeat(300));
    const [code, big, mid] = pills(sb);
    assert.equal(textOf(byClass(code, 'composer-pill-label')[0]), 'Pasted code');
    assert.equal(textOf(byClass(big, 'composer-pill-hint')[0]), '1.2k chars');
    assert.equal(textOf(byClass(mid, 'composer-pill-hint')[0]), '300 chars');
    assert.equal(textOf(byClass(big, 'composer-pill-label')[0]), 'Pasted text');
  });
  it('code detection needs two lines and a code token', () => {
    const sb = makeSandbox();
    assert.equal(sb.fn.composerLooksLikeCode('const x = 1;'), false, 'one line is never code');
    assert.equal(sb.fn.composerLooksLikeCode('hello there\nsecond line'), false);
    assert.equal(sb.fn.composerLooksLikeCode('a\nimport os'), true);
    assert.equal(sb.fn.composerLooksLikeCode('default\nvalue'), false, '"def" inside a word is not code');
  });
  it('sent text for a paste is unchanged: the pasted text itself, joined as before', () => {
    const sb = makeSandbox();
    sb.fn.openComposer({});
    paste(sb, 'one\ntwo');
    assert.equal(sb.fn.composerPartsText(sb.state.composer.items, 'tail'), 'one\ntwo\n\ntail');
  });
});

describe('(c) the parts row lives inside the field card', () => {
  it('one card holds both the pill container and the textarea', () => {
    const sb = makeSandbox();
    sb.fn.openComposer({});
    const cards = byClass(sb.sheet(), 'composer-card');
    assert.equal(cards.length, 1);
    assert.equal(byClass(cards[0], 'composer-items').length, 1, 'parts row inside the card');
    assert.equal(findAll(cards[0], (x) => x.tag === 'textarea').length, 1, 'textarea inside the card');
    // and the parts row is above the field in the card
    const kids = cards[0].children.map((k: any) => String(k.attrs.class || ''));
    assert.ok(kids.findIndex((c: string) => c.includes('composer-items')) < kids.findIndex((c: string) => c.includes('composer-input-row')));
  });
});

describe('(d) a quote serialises as a Markdown block quote, in staged order', () => {
  it('"Quoted note:" then every line prefixed with "> ", at its staged position', () => {
    const sb = makeSandbox();
    const items = [
      { kind: 'text', text: 'before' },
      { kind: 'quote', noteId: 'cn-1', text: 'line1\nline2' },
      { kind: 'voice', blob: {}, secs: 3 },
    ];
    assert.equal(sb.fn.composerPartsText(items, 'after'),
      'before\n\nQuoted note:\n> line1\n> line2\n\n[Voice note 1]\n\nafter');
    assert.equal(sb.fn.composerPartsText([{ kind: 'quote', noteId: 'n', text: 'line1\nline2' }], ''), 'Quoted note:\n> line1\n> line2');
  });
});

describe('(e) openComposer with quotes stages quote pills', () => {
  it('a note passed in opts.quotes is a "Note" pill with its first words, and ✕ removes it', () => {
    const sb = makeSandbox();
    sb.fn.openComposer({ conv: CONV_ON, quotes: [NOTE] });
    assert.deepEqual(sb.state.composer.items.map((i: any) => [i.kind, i.noteId]), [['quote', NOTE.id]]);
    const [pill] = pills(sb);
    assert.equal(textOf(byClass(pill, 'composer-pill-label')[0]), 'Note');
    assert.match(textOf(byClass(pill, 'composer-pill-hint')[0]), /^Window: 45 days/);
    // tapping the body previews the note, view-only (no Edit callback)
    byClass(pill, 'composer-chip-body')[0].click();
    assert.equal(sb.previews.length, 1);
    assert.equal(sb.previews[0].item.text, NOTE.text);
    assert.equal(sb.previews[0].onEdit, null, 'quotes have no Edit action');
    // remove
    byLabel(pill, 'Remove this quote')[0].click();
    assert.equal(sb.state.composer.items.length, 0);
  });
});

describe('(g) the "Quote a note" button only exists on reply composers with notes on', () => {
  it('present for a reply with notes, absent for a reply without and for a new conversation', () => {
    const on = makeSandbox(); on.fn.openComposer({ conv: CONV_ON });
    assert.equal(byLabel(on.sheet(), 'Quote a note').length, 1);
    const off = makeSandbox(); off.fn.openComposer({ conv: CONV_OFF });
    assert.equal(byLabel(off.sheet(), 'Quote a note').length, 0);
    const fresh = makeSandbox(); fresh.fn.openComposer({});
    assert.equal(byLabel(fresh.sheet(), 'Quote a note').length, 0);
  });
});

describe('the quote picker (composer control row)', () => {
  it('lists the conversation notes pinned first, tapping one stages its pill and tapping it again removes it', async () => {
    const sb = makeSandbox({ notes: [NOTE, NOTE_PINNED] });
    sb.fn.openComposer({ conv: CONV_ON });
    byLabel(sb.sheet(), 'Quote a note')[0].click();
    await flush();
    assert.deepEqual(sb.apiCalls, ['/conversations/vi-aaaaaaaaaaaa/notes']);
    const rows = byClass(sb.sheet(), 'composer-quote-row');
    assert.equal(rows.length, 2);
    assert.match(textOf(rows[0]), /Pinned decision/, 'pinned first');
    rows[1].click();
    assert.deepEqual(sb.state.composer.items.map((i: any) => i.noteId), [NOTE.id]);
    byClass(sb.sheet(), 'composer-quote-row')[1].click();
    assert.equal(sb.state.composer.items.length, 0, 'a second tap un-quotes');
  });
  it('says so when the conversation has no notes', async () => {
    const sb = makeSandbox({ notes: [] });
    sb.fn.openComposer({ conv: CONV_ON });
    byLabel(sb.sheet(), 'Quote a note')[0].click();
    await flush();
    assert.match(textOf(byClass(sb.sheet(), 'composer-quote-menu')[0]), /No notes in this conversation yet\./);
  });
});
