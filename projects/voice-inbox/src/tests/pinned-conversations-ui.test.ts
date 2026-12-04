/**
 * Pinned conversations — the PWA side (2026-11-30, schema v29). Real slices
 * of public/app.js against a stub DOM:
 *   - renderListBody's Pinned group: newest pin first, rows lifted out of
 *     their band, an older-band pinned row kept, unpinned bands unchanged;
 *   - listSignature's pin field;
 *   - the optimistic toggle: flip, toast, settle, revert, archive surface,
 *     freshest-state read;
 *   - the Pin / Unpin entry on both sheets, the row's pin mark, the styles
 *     and the shell bump.
 * Red before the feature, except PU3: that one is the no-pins regression
 * guard and is green on both sides by design.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const SW_SRC = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');
const STYLES_SRC = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');

const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as FunctionConstructor;

/** A top-level (async) function of app.js, up to the next top-level function. */
function sliceFn(name: string): string {
  const startM = new RegExp(`\\n(?:async\\s+)?function ${name}\\(`).exec(src);
  assert.ok(startM, `${name} not found in public/app.js`);
  const rest = src.slice(startM.index + 1);
  const endM = /\n(?:async\s+)?function \w+\(/.exec(rest.slice(1));
  const end = endM ? 1 + endM.index : rest.length;
  return rest.slice(0, end);
}

interface FakeEl {
  tag: string;
  attrsMap: Map<string, string>;
  handlers: Record<string, Array<(e?: unknown) => void>>;
  children: unknown[];
}

function makeH() {
  return (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl => {
    const node: FakeEl = { tag, attrsMap: new Map(), handlers: {}, children: [] };
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') (node.handlers[k.slice(2)] ??= []).push(v as (e?: unknown) => void);
      else node.attrsMap.set(k, v === true ? '' : String(v));
    }
    node.children = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
    return node;
  };
}

function textOf(node: unknown): string {
  if (node === null || typeof node !== 'object') return String(node ?? '');
  const el = node as FakeEl;
  return Array.isArray(el.children) ? el.children.map(textOf).join('') : '';
}

/** The ids and bar markers top to bottom (rows are `{marker:'row', id}`). */
function flatSequence(nodes: unknown[]): string[] {
  const out: string[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== 'object') return;
    const el = n as { marker?: string; id?: string; children?: unknown[] };
    if (el.marker && el.id) { out.push(el.id); return; }
    if (el.marker) { out.push(el.marker); return; }
    for (const c of el.children ?? []) walk(c);
  };
  for (const n of nodes) walk(n);
  return out;
}

function findByClass(nodes: unknown[], cls: string): FakeEl | undefined {
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    const el = n as FakeEl;
    if (el.attrsMap && (el.attrsMap.get('class') ?? '').split(' ').includes(cls)) return el;
    const inner = Array.isArray(el.children) ? findByClass(el.children, cls) : undefined;
    if (inner) return inner;
  }
  return undefined;
}

/** The SAME collaborator list select-mark-read's harness passes: the Pinned
 *  group must render with no new collaborator. */
async function listHarness(conversations: unknown[], selected: Set<string> | null): Promise<unknown[]> {
  const factory = new AsyncFunction(
    'document', 'h', 'state', 'topBar', 'viewSwitch', 'emptyBlock', 'conversationRow', 'bulkBar', 'readyBulkBar',
    `${sliceFn('renderListBody')}\nreturn { renderListBody };`,
  );
  const h = makeH();
  const rowsEl = h('div', { id: 'list-rows' });
  // renderListBody swaps the body with replaceChildren (a real DOM method the bare stub lacks).
  (rowsEl as FakeEl & { replaceChildren: (...kids: unknown[]) => void }).replaceChildren =
    (...kids: unknown[]) => { rowsEl.children = kids.flat(Infinity); };
  const state = { conversations, total: conversations.length + 5, selected };
  const built = await factory(
    { getElementById: (id: string) => (id === 'list-rows' ? rowsEl : null) },
    h, state,
    () => h('div', {}, 'topbar'),
    () => h('div', {}, 'switch'),
    () => h('div', {}, 'empty'),
    (c: { conversation_id: string }) => ({ marker: 'row', id: c.conversation_id }),
    () => ({ marker: state.selected !== null ? 'selection-bar' : 'failed-bar' }),
    () => ({ marker: 'ready-bar' }),
  ) as { renderListBody: () => void };
  built.renderListBody();
  return rowsEl.children;
}

// Server order (rank, then newest update): running, ready, ready(pinned),
// concluded(pinned), cancelled, done(older band, pinned).
const PINNED_FIXTURE = [
  { conversation_id: 'd', status: 'running', band: 'live', pinned_at: null },
  { conversation_id: 'a', status: 'ready', band: 'live', pinned_at: null },
  { conversation_id: 'e', status: 'ready', band: 'live', pinned_at: '2026-11-30T09:00:00.000Z' },
  { conversation_id: 'b', status: 'concluded', band: 'history', pinned_at: '2026-11-30T09:00:00.000Z' },
  { conversation_id: 'h', status: 'cancelled', band: 'history', pinned_at: null },
  { conversation_id: 'c', status: 'done', band: 'older', pinned_at: '2026-11-30T10:00:00.000Z' },
];

describe('pinned conversations — Recent list (renderListBody, real slice)', () => {
  it('PU1: the Pinned group heads the list, newest pin first (ties by id, descending), rows lifted out of their band, an older-band pin kept', async () => {
    const placed = await listHarness(PINNED_FIXTURE, null);
    assert.deepEqual(flatSequence(placed), ['c', 'e', 'b', 'd', 'a', 'h']);
    const group = placed[1] as FakeEl;
    assert.equal(group.attrsMap.get('class'), 'rows-group list-band list-band-pinned');
    assert.equal(group.attrsMap.get('aria-label'), 'Pinned');
    const label = group.children[0] as FakeEl;
    assert.equal(label.attrsMap.get('class'), 'list-group-label');
    assert.equal(label.attrsMap.get('aria-hidden'), 'true');
    assert.equal(textOf(label), 'Pinned');
  });

  it('PU2: selection mode — the one selection bar still heads the whole body, above the Pinned group', async () => {
    const placed = await listHarness(PINNED_FIXTURE, new Set<string>());
    assert.deepEqual(flatSequence(placed), ['selection-bar', 'c', 'e', 'b', 'd', 'a', 'h']);
  });

  it('PU3: no pinned rows — no Pinned group, the bands render exactly as before', async () => {
    const plain = [
      { conversation_id: 'd', status: 'running', band: 'live', pinned_at: null },
      { conversation_id: 'a', status: 'ready', band: 'live', pinned_at: null },
      { conversation_id: 'b', status: 'concluded', band: 'history', pinned_at: null },
      { conversation_id: 'h', status: 'cancelled', band: 'history' },
    ];
    const placed = await listHarness(plain, null);
    assert.deepEqual(flatSequence(placed), ['d', 'a', 'b', 'h']);
    assert.equal(findByClass(placed, 'list-band-pinned'), undefined);
  });

  it('PU4: listSignature moves when only pinned_at moves', () => {
    const { listSignature } = new Function('Date', `${sliceFn('listSignature')}\n; return { listSignature };`)(
      { now: () => 0 }
    ) as { listSignature: (rows: unknown[]) => string };
    const base = { conversation_id: 'vi-a1b2c3d4e5f6', state: 'done', updated_at: '2026-11-30T10:00:00.000Z', task_count: 1, pinned_at: null };
    const sig = listSignature([base]);
    assert.equal(listSignature([{ ...base }]), sig);
    assert.notEqual(listSignature([{ ...base, pinned_at: '2026-11-30T11:00:00.000Z' }]), sig);
  });
});

interface ToggleHarness {
  fns: {
    conversationPinnedAt: (c: unknown) => string | null;
    applyLocalPin: (id: string, at: string | null) => void;
    toggleConversationPin: (c: unknown) => Promise<void>;
  };
  apiCalls: Array<{ path: string; opts: Record<string, unknown> }>;
  notices: string[];
  refreshed: unknown[];
  renders: { list: number; archive: number };
  settle: (outcome: { value?: unknown; error?: unknown }) => void;
}

/** The toggle sandbox: the REAL conversationPinnedAt + applyLocalPin +
 *  toggleConversationPin slices; api() answers when the test settles it. */
async function toggleHarness(state: Record<string, unknown>): Promise<ToggleHarness> {
  const slices = ['conversationPinnedAt', 'applyLocalPin', 'toggleConversationPin'].map((n) => sliceFn(n)).join('\n');
  const apiCalls: ToggleHarness['apiCalls'] = [];
  const notices: string[] = [];
  const refreshed: unknown[] = [];
  const renders = { list: 0, archive: 0 };
  let pending: { resolve: (v: unknown) => void; reject: (e: unknown) => void } | null = null;
  const api = (path: string, opts: Record<string, unknown>) => {
    apiCalls.push({ path, opts });
    return new Promise((resolve, reject) => { pending = { resolve, reject }; });
  };
  const factory = new AsyncFunction(
    'state', 'api', 'showNotice', 'refreshConversations', 'isSplitViewport', 'renderListBody', 'renderArchiveBody',
    `${slices}\nreturn { conversationPinnedAt, applyLocalPin, toggleConversationPin };`,
  );
  const fns = await factory(
    state, api,
    (text: string) => { notices.push(text); },
    async (force: unknown) => { refreshed.push(force); },
    () => false,
    () => { renders.list += 1; },
    () => { renders.archive += 1; },
  ) as ToggleHarness['fns'];
  return {
    fns, apiCalls, notices, refreshed, renders,
    settle: (o) => {
      const p = pending;
      assert.ok(p, 'no api call is pending');
      pending = null;
      if ('error' in o) p.reject(o.error);
      else p.resolve(o.value);
    },
  };
}

type Conv = { conversation_id: string; pinned_at: string | null };

describe('pinned conversations — the optimistic toggle (real slices)', () => {
  it('PU5a: pin — the row flips and the toast shows before the server answers, then the server stamp settles and the list refreshes', async () => {
    const conversations: Conv[] = [{ conversation_id: 'x', pinned_at: null }];
    const state = { view: 'list', conversations, conversation: null, archive: null };
    const t = await toggleHarness(state);
    const p = t.fns.toggleConversationPin(conversations[0]);
    assert.equal(typeof conversations[0].pinned_at, 'string', 'optimistic flip');
    assert.equal(t.renders.list, 1);
    assert.deepEqual(t.notices, ['Pinned']);
    assert.equal(t.apiCalls[0].path, '/conversations/x/pin');
    assert.equal(t.apiCalls[0].opts.method, 'POST');
    assert.deepEqual(JSON.parse(String(t.apiCalls[0].opts.body)), { pinned: true });
    t.settle({ value: { ok: true, changed: true, pinned_at: '2026-11-30T12:00:00.000Z' } });
    await p;
    assert.equal(conversations[0].pinned_at, '2026-11-30T12:00:00.000Z', 'the server stamp settles');
    assert.deepEqual(t.refreshed, [true]);
  });

  it('PU5b: unpin — the toast says Unpinned, the body says false, the stamp clears', async () => {
    const conversations: Conv[] = [{ conversation_id: 'x', pinned_at: '2026-11-30T09:00:00.000Z' }];
    const t = await toggleHarness({ view: 'list', conversations, conversation: null, archive: null });
    const p = t.fns.toggleConversationPin(conversations[0]);
    assert.equal(conversations[0].pinned_at, null, 'optimistic unpin');
    assert.deepEqual(t.notices, ['Unpinned']);
    assert.deepEqual(JSON.parse(String(t.apiCalls[0].opts.body)), { pinned: false });
    t.settle({ value: { ok: true, changed: true, pinned_at: null } });
    await p;
    assert.equal(conversations[0].pinned_at, null);
    assert.deepEqual(t.refreshed, [true]);
  });

  it('PU5c: a failed write puts the old state back and says so; no refresh', async () => {
    const conversations: Conv[] = [{ conversation_id: 'x', pinned_at: null }];
    const t = await toggleHarness({ view: 'list', conversations, conversation: null, archive: null });
    const p = t.fns.toggleConversationPin(conversations[0]);
    t.settle({ error: Object.assign(new Error('boom'), { status: 500 }) });
    await p;
    assert.equal(conversations[0].pinned_at, null, 'reverted');
    assert.deepEqual(t.notices, ['Pinned', 'Could not pin that.']);
    assert.deepEqual(t.refreshed, []);
    assert.equal(t.renders.list, 2, 'the flip and the revert both re-render');
  });

  it('PU5d: a lost session reverts silently (the login sheet is already up)', async () => {
    const conversations: Conv[] = [{ conversation_id: 'x', pinned_at: null }];
    const t = await toggleHarness({ view: 'list', conversations, conversation: null, archive: null });
    const p = t.fns.toggleConversationPin(conversations[0]);
    t.settle({ error: Object.assign(new Error('expired'), { status: 401 }) });
    await p;
    assert.equal(conversations[0].pinned_at, null);
    assert.deepEqual(t.notices, ['Pinned']);
    assert.deepEqual(t.refreshed, []);
  });

  it('PU5e: pinned from Older conversations — the archive row flips and the archive re-renders, not the list', async () => {
    const rows: Conv[] = [{ conversation_id: 'y', pinned_at: null }];
    const t = await toggleHarness({ view: 'archive', conversations: [], conversation: null, archive: { rows } });
    const p = t.fns.toggleConversationPin(rows[0]);
    assert.equal(typeof rows[0].pinned_at, 'string');
    assert.equal(t.renders.archive, 1);
    assert.equal(t.renders.list, 0);
    t.settle({ value: { ok: true, changed: true, pinned_at: '2026-11-30T12:00:00.000Z' } });
    await p;
    assert.equal(rows[0].pinned_at, '2026-11-30T12:00:00.000Z');
  });

  it('PU5f: the pin state is read from the freshest copy (the open conversation), not the stale object a sheet holds', async () => {
    const t = await toggleHarness({
      view: 'conversation',
      conversations: [],
      conversation: { conversation_id: 'x', pinned_at: '2026-11-30T09:00:00.000Z' },
      archive: null,
    });
    assert.equal(t.fns.conversationPinnedAt({ conversation_id: 'x', pinned_at: null }), '2026-11-30T09:00:00.000Z');
    assert.equal(t.fns.conversationPinnedAt({ conversation_id: 'z', pinned_at: null }), null);
  });
});

describe('pinned conversations — entry points, mark, styles, shell', () => {
  it('PU6: pinMenuRow labels Pin / Unpin from the pin state and closes the sheet before it toggles', () => {
    const events: string[] = [];
    const { pinMenuRow } = new Function(
      'h', 'notesGlyph', 'closeSheet', 'toggleConversationPin', 'conversationPinnedAt',
      `${sliceFn('pinMenuRow')}\nreturn { pinMenuRow };`,
    )(
      makeH(),
      () => ({ tag: 'svg', attrsMap: new Map(), handlers: {}, children: [] }),
      () => { events.push('close'); },
      (c: { conversation_id: string }) => { events.push('toggle:' + c.conversation_id); },
      (c: { pinned_at: string | null }) => c.pinned_at || null,
    ) as { pinMenuRow: (c: unknown) => FakeEl };
    const unpinned = pinMenuRow({ conversation_id: 'x', pinned_at: null });
    assert.equal(textOf(unpinned), 'Pin');
    assert.equal(unpinned.attrsMap.get('class'), 'menu-row');
    unpinned.handlers.click[0]();
    assert.deepEqual(events, ['close', 'toggle:x']);
    assert.equal(textOf(pinMenuRow({ conversation_id: 'x', pinned_at: '2026-11-30T09:00:00.000Z' })), 'Unpin');
  });

  it('PU7: both sheets carry the entry, a pinned row carries the mark, the styles are in place and the shell bump names the feature', () => {
    for (const sheet of ['openRowActionsSheet', 'openConversationActionsSheet']) {
      assert.ok(sliceFn(sheet).includes('rows.push(pinMenuRow(conv));'), `${sheet} must carry the Pin / Unpin entry`);
    }
    assert.ok(sliceFn('conversationRow').includes("conv.pinned_at ? h('span', { class: 'row-pin'"), 'a pinned row carries the pin mark');
    assert.ok(sliceFn('renderListBody').includes("h('p', { class: 'list-group-label', 'aria-hidden': 'true' }, 'Pinned')"));
    const lastChipFlash = STYLES_SRC.lastIndexOf('.chip-flash {');
    for (const sel of ['.list-group-label {', '.list-band-pinned > .list-group-label + * {', '.row-pin {']) {
      const at = STYLES_SRC.indexOf(sel);
      assert.ok(at !== -1, `styles.css missing ${sel}`);
      assert.ok(at < lastChipFlash, `${sel} must sit before the last .chip-flash rule`);
    }
    const cache = Number(/const SHELL_CACHE = 'voice-inbox-shell-v(\d+)'/.exec(SW_SRC)?.[1]);
    const app = Number(/const SHELL_VERSION = 'v(\d+)'/.exec(src)?.[1]);
    assert.equal(app, cache, 'SHELL_VERSION parity');
    const pinLine = /^\/\/ v(\d+): conversations can be pinned\b/m.exec(SW_SRC);
    assert.ok(pinLine, 'the sw.js changelog names the pin feature');
    assert.ok(Number(pinLine[1]) > 282 && Number(pinLine[1]) <= cache);
  });
});
