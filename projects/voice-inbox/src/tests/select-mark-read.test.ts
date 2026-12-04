/**
 * Select-and-mark-as-read (vi-19c1b3e037c7, 2026-10-18): the course
 * correction over the ready bulk bar (vi-4b1dc98517b9) — the operator reads
 * the inbox like mail: select threads (a row's long-press Select, the failed
 * bar's Select, the ready bar's select-the-ready entry), then mark the
 * CHOSEN ones read from the selection bar. The blanket "Mark all read" is
 * retired.
 *
 * Three layers, the ready-bulk-bar idiom:
 *
 *   Source pins:
 *     a. renderListBody hoists ONE selection bar above the bands while
 *        selecting (even over an empty live band) and keeps both in-band
 *        bars (failed >=2, ready >=2) out of selection mode;
 *     b. renderView ends selection on any navigation — the bar cannot follow
 *        into the archive;
 *     c. bulkBar's selecting branch offers Mark as read / Retry selected /
 *        Cancel selected / Done, gated by unreadAnswer / every-failed /
 *        any-cancellable; its plain branch keeps Retry all / Cancel all /
 *        Select;
 *     d. readyBulkBar enters selection with the Ready rows prechosen;
 *     e. markConversationsRead posts /viewed once per unviewed answer
 *        (viewPosts registration), ends selection, refreshes forced;
 *     f. the blanket "Mark all read" string is gone.
 *
 *   Behavioural arms run the REAL sliced functions (readyBulkBar / bulkBar /
 *   markConversationsRead / unreadAnswer / renderListBody) against a stub
 *   DOM — the Select prechoose, the Mark-as-read gating and post scope, the
 *   selection exit, every notice branch of the bulk post, and the bar
 *   placement through the band nesting.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const APP_JS = join(PKG_ROOT, 'public', 'app.js');

const src = readFileSync(APP_JS, 'utf8');

function sliceFn(source: string, name: string): string {
  // Top-level functions may be `async function` — the match must keep the
  // `async` prefix or awaits inside the slice parse as a sync-function
  // SyntaxError, and the end-scan must see `async function` boundaries too.
  const startM = new RegExp(`\\n(?:async\\s+)?function ${name}\\(`).exec(source);
  assert.ok(startM, `${name} not found in public/app.js`);
  const rest = source.slice(startM.index + 1);
  const endM = /\n(?:async\s+)?function \w+\(/.exec(rest.slice(1));
  const end = endM ? 1 + endM.index : rest.length;
  return rest.slice(0, end);
}

describe('select-and-mark-as-read — source pins', () => {
  it('a: renderListBody hoists the selection bar above the bands and hides the in-band bars', () => {
    const list = sliceFn(src, 'renderListBody');
    assert.ok(list.includes('blocks.push(bulkBar(state.conversations));'),
      'selection mode heads the WHOLE body with one bar, not a band-local header');
    const hoistIdx = list.indexOf('blocks.push(bulkBar(state.conversations));');
    const liveIdx = list.indexOf('if (live.length) {');
    assert.ok(hoistIdx !== -1 && liveIdx > hoistIdx,
      'the hoisted bar is pushed before the live band');
    assert.ok(list.includes('if (!selecting) {'), 'the in-band bars sit behind the selecting guard');
    assert.ok(list.includes('readyRows.length >= 2'), 'the ready bar needs two or more ready rows');
    assert.ok(list.includes('readyBulkBar(readyRows)'), 'the ready bar is fed the ready rows themselves');
  });

  it('b: renderView ends selection on any navigation', () => {
    const nav = sliceFn(src, 'renderView');
    assert.ok(nav.includes('state.selected = null;'),
      'navigating away (e.g. into the archive) must not leave selection mode on');
  });

  it('c: bulkBar offers the mail-style selecting actions and keeps the plain ones', () => {
    const bar = sliceFn(src, 'bulkBar');
    for (const s of [
      'markConversationsRead(chosenRows, markBtn)',
      'disabled: anyUnread ? null : true',
      "act('Retry selected', () => retryConversations(chosen), !allFailed)",
      "act('Cancel selected', () => openCancelThreadsSheet(chosen), !anyCancellable)",
      "act('Done', () => { state.selected = null; renderListBody(); })",
      "act('Retry all', () => retryConversations(chosen))",
      "act('Cancel all', () => openCancelThreadsSheet(chosen))",
      "act('Select', () => { state.selected = new Set(); renderListBody(); })",
      'chosenRows.some(unreadAnswer)',
    ]) {
      assert.ok(bar.includes(s), `bulkBar missing ${s}`);
    }
  });

  it('d: readyBulkBar enters selection with the Ready rows prechosen', () => {
    const bar = sliceFn(src, 'readyBulkBar');
    assert.ok(bar.includes("'Select the ready conversations'"),
      'readyBulkBar keeps a labelled Select entry');
    assert.ok(bar.includes('state.selected = new Set(rows.map((r) => r.conversation_id));'),
      'the Select prechooses exactly the ready rows');
    assert.ok(!bar.includes('markConversationsRead'), 'the ready bar no longer marks anything itself');
  });

  it('e: markConversationsRead posts the thread-view endpoint, exits selection, refreshes forced', () => {
    const mark = sliceFn(src, 'markConversationsRead');
    assert.ok(mark.includes("'/viewed'"), 'the POST goes to /conversations/:id/viewed');
    assert.ok(mark.includes("body: '{}'"), 'the viewed body is {} — the server now() stamps the view');
    assert.ok(mark.includes('viewPosts.add(key)') && mark.includes('viewPosts.delete(key)'),
      'posts are registered in viewPosts and dropped again on failure');
    assert.ok(mark.includes('if (!unreadAnswer(conv)) continue;'),
      'the post loop and the button gate read the SAME predicate');
    assert.ok(mark.includes('state.selected = null;'), 'a completed mark ends selection mode');
    assert.ok(mark.includes('refreshConversations(true)'), 'the list refresh is forced');
  });

  it('f: the blanket "Mark all read" is retired', () => {
    assert.ok(!src.includes("'Mark all read'"),
      'the blanket action the operator corrected away from must not come back');
  });

  it('g: the sheet\'s Select follows the list body, and an emptied list ends selection', () => {
    const sheet = sliceFn(src, 'openRowActionsSheet');
    assert.ok(sheet.includes("state.view === 'list' || (state.view === 'conversation' && isSplitViewport())"),
      'Select renders where the list body renders — including the split desktop beside an open conversation');
    const list = sliceFn(src, 'renderListBody');
    const emptyBranch = list.slice(list.indexOf("if (state.conversations.length === 0) {"));
    assert.ok(emptyBranch.includes('state.selected = null;'),
      'an emptied list ends selection — the bar cannot render there');
  });
});

// ---------------------------------------------------------------------------
// Behavioural arms — real sliced functions against a stub DOM
// ---------------------------------------------------------------------------

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  attrsMap: Map<string, string>;
  handlers: Record<string, ((e?: unknown) => void)[]>;
  children: unknown[];
  disabled: boolean;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  addEventListener: (k: string, fn: (e?: unknown) => void) => void;
  append: (...kids: unknown[]) => void;
  replaceChildren: (...kids: unknown[]) => void;
  remove: () => void;
  focus: () => void;
  querySelector: (sel: string) => FakeEl | null;
}

function makeH() {
  return (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl => {
    const node: FakeEl = {
      tag,
      attrs: attrs ?? {},
      children: [],
      attrsMap: new Map(),
      handlers: {},
      disabled: false,
      setAttribute(k: string, v: string) { node.attrsMap.set(k, String(v)); },
      getAttribute(k: string) { return node.attrsMap.has(k) ? String(node.attrsMap.get(k)) : null; },
      addEventListener(k: string, fn: (e?: unknown) => void) { (node.handlers[k] ??= []).push(fn); },
      append(...kids: unknown[]) { node.children.push(...(kids.flat(Infinity) as unknown[])); },
      replaceChildren(...kids: unknown[]) { node.children = kids.flat(Infinity) as unknown[]; },
      remove() { /* not the unit under test */ },
      focus() { /* not the unit under test */ },
      querySelector() { return null; },
    };
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as (e?: unknown) => void);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    node.children = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
    return node;
  };
}

function rowText(node: FakeEl): string {
  let out = '';
  const walk = (n: FakeEl) => {
    for (const c of n.children) {
      if (c && (c as FakeEl).tag !== undefined && Array.isArray((c as FakeEl).children)) walk(c as FakeEl);
      else out += String(c);
    }
  };
  walk(node);
  return out;
}

function buttonsOf(node: FakeEl): FakeEl[] {
  return node.children.filter((c) => (c as FakeEl).tag === 'button') as FakeEl[];
}

function buttonByLabel(node: FakeEl, label: string): FakeEl | undefined {
  return buttonsOf(node).find((b) => rowText(b) === label);
}

function isDisabled(b: FakeEl): boolean {
  return b.attrsMap.has('disabled');
}

interface ApiCall { path: string; opts: Record<string, unknown> }

interface Harness {
  readyBulkBar: (rows: unknown[]) => FakeEl;
  bulkBar: (rows: unknown[]) => FakeEl;
  markConversationsRead: (rows: unknown[]) => Promise<void>;
  unreadAnswer: (conv: unknown) => boolean;
  ApiError: new (status: number, message: string) => Error & { status: number };
  state: { selected: Set<string> | null };
  apiCalls: ApiCall[];
  notices: string[];
  refreshed: number[];
  renders: number[];
  viewPosts: Set<string>;
  pushApi: (...results: unknown[]) => void;
  flush: () => Promise<void>;
}

/** The mark sandbox: real readyBulkBar + bulkBar + markConversationsRead +
 *  unreadAnswer slices; api() answers from a canned queue (a plain value
 *  resolves, an Error throws); showNotice/refreshConversations/renderListBody
 *  record. One shared `state` object so the bars and the mark see the same
 *  selection. */
async function harness(): Promise<Harness> {
  const apiErrorSrc = /class ApiError extends Error \{[\s\S]*?\n\}/.exec(src)?.[0];
  assert.ok(apiErrorSrc, 'ApiError class not found in app.js');
  const slices = ['readyBulkBar', 'bulkBar', 'markConversationsRead', 'unreadAnswer']
    .map((n) => sliceFn(src, n)).join('\n');
  const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as FunctionConstructor;
  const factory = new AsyncFunction(
    'h', 'api', 'showNotice', 'refreshConversations', 'viewPosts', 'state',
    'TERMINAL_STATUSES', 'retryConversations', 'openCancelThreadsSheet', 'renderListBody',
    `${apiErrorSrc}\n${slices}\nreturn { readyBulkBar, bulkBar, markConversationsRead, unreadAnswer, ApiError };`,
  );

  const apiCalls: ApiCall[] = [];
  const notices: string[] = [];
  const refreshed: number[] = [];
  const renders: number[] = [];
  const h = makeH();
  const queue: Array<() => unknown> = [];
  const viewPosts = new Set<string>(); // the SAME set the slices close over
  const state: Harness['state'] = { selected: null };
  const api = (path: string, opts: Record<string, unknown> = {}) => {
    apiCalls.push({ path, opts });
    const next = queue.shift();
    if (!next) throw new Error(`api('${path}') with an empty stub queue`);
    return Promise.resolve().then(next as () => unknown);
  };
  const exposed = await factory(
    h, api,
    (text: string) => notices.push(text),
    (force?: boolean) => { refreshed.push(force === true ? 1 : 0); },
    viewPosts, state,
    ['viewed', 'concluded', 'cancelled', 'done'], // TERMINAL_STATUSES, verbatim
    () => { throw new Error('retryConversations not expected in these arms'); },
    () => { throw new Error('openCancelThreadsSheet not expected in these arms'); },
    () => { renders.push(1); },
  ) as Omit<Harness, 'apiCalls' | 'notices' | 'refreshed' | 'renders' | 'viewPosts' | 'state' | 'pushApi' | 'flush'>;
  return {
    ...exposed,
    state, apiCalls, notices, refreshed, renders, viewPosts,
    pushApi: (...results: unknown[]) => {
      for (const r of results) {
        if (r instanceof Error) queue.push(() => { throw r; });
        else queue.push(() => r);
      }
    },
    flush: async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); },
  };
}

/** A ready row with a landed, unviewed answer. */
function readyRow(id: string): Record<string, unknown> {
  return {
    conversation_id: id,
    status: 'ready',
    answer_landed_at: '2026-10-18T05:00:00.000Z',
    viewed_at: null,
  };
}

describe('unreadAnswer (real slice)', () => {
  it('is true only for an answer landed and not viewed since', async () => {
    const t = await harness();
    assert.equal(t.unreadAnswer(readyRow('a')), true);
    assert.equal(t.unreadAnswer({ ...readyRow('b'), viewed_at: '2026-10-18T05:30:00.000Z' }), false,
      'viewed after the landing — read');
    assert.equal(t.unreadAnswer({ ...readyRow('c'), viewed_at: '2026-10-18T04:30:00.000Z' }), true,
      'viewed BEFORE the landing — a fresh answer is waiting');
    assert.equal(t.unreadAnswer({ conversation_id: 'd', status: 'ready', answer_landed_at: null, viewed_at: null }), false);
    assert.equal(t.unreadAnswer(null), false);
  });
});

describe('readyBulkBar (real slice, stub DOM)', () => {
  it('renders the count and one Select that prechooses the ready rows', async () => {
    const t = await harness();
    const bar = t.readyBulkBar([readyRow('a'), readyRow('b'), readyRow('c')]);
    assert.equal(bar.getAttribute('role'), 'group');
    assert.equal(bar.getAttribute('aria-label'), 'Ready answers');
    assert.ok(bar.attrsMap.get('class')?.includes('ready-bar'), 'carries the ready-bar class');
    const buttons = buttonsOf(bar);
    assert.equal(buttons.length, 1, 'one action: Select');
    const select = buttons[0];
    assert.equal(rowText(bar), '3 readySelect');
    assert.equal(select.getAttribute('aria-label'), 'Select the ready conversations');
    select.handlers.click![0]!();
    assert.deepEqual([...t.state.selected!].sort(), ['a', 'b', 'c'],
      'selection mode opens with exactly the ready rows chosen');
    assert.equal(t.renders.length, 1, 'the list re-renders into selection mode');
  });
});

describe('bulkBar (real slice, stub DOM)', () => {
  it('selecting over a mixed selection: count, gated actions, Done', async () => {
    const t = await harness();
    t.state.selected = new Set(['a', 'b', 'c']);
    const convs = [
      readyRow('a'),                                            // unviewed answer
      { conversation_id: 'b', status: 'failed', answer_landed_at: null, viewed_at: null },
      { ...readyRow('c'), viewed_at: '2026-10-18T05:30:00.000Z' }, // already read
    ];
    const bar = t.bulkBar(convs);
    assert.equal(bar.getAttribute('aria-label'), 'Selected conversations');
    assert.ok(rowText(bar).includes('3 selected'));
    const mark = buttonByLabel(bar, 'Mark as read');
    const retry = buttonByLabel(bar, 'Retry selected');
    const cancel = buttonByLabel(bar, 'Cancel selected');
    const done = buttonByLabel(bar, 'Done');
    assert.ok(mark && retry && cancel && done, 'all four selecting actions render');
    assert.equal(isDisabled(mark!), false, 'an unviewed answer among the chosen enables the mark');
    assert.equal(isDisabled(retry!), true, 'retry needs EVERY chosen row failed');
    assert.equal(isDisabled(cancel!), false, 'a failed row can still be cancelled');
    assert.equal(isDisabled(done!), false);
  });

  it('Mark as read posts only the unviewed answers, then ends selection and refreshes', async () => {
    const t = await harness();
    t.state.selected = new Set(['a', 'b', 'c']);
    t.pushApi({ ok: true, changed: true, viewed_at: '2026-10-18T05:30:00.000Z' });
    const convs = [
      readyRow('a'),
      { conversation_id: 'b', status: 'failed', answer_landed_at: null, viewed_at: null },
      { ...readyRow('c'), viewed_at: '2026-10-18T05:30:00.000Z' },
    ];
    const bar = t.bulkBar(convs);
    const mark = buttonByLabel(bar, 'Mark as read')!;
    mark.handlers.click![0]!();
    assert.equal(mark.disabled, true, 'the button disables while the posts fly');
    await t.flush();
    assert.deepEqual(t.apiCalls.map((c) => c.path), ['/conversations/a/viewed'],
      'the failed row has no answer to view; the read row is skipped');
    assert.equal(t.apiCalls[0].opts.body, '{}');
    assert.equal(t.state.selected, null, 'the mark ends selection mode');
    assert.deepEqual(t.refreshed, [1], 'one forced refresh');
    assert.equal(t.notices.length, 0, 'full success is silent — the settling list is the feedback');
    assert.ok(t.viewPosts.has('a|2026-10-18T05:00:00.000Z'), 'the post is registered in viewPosts');
  });

  it('selecting over nothing markable: Mark as read is disabled and inert', async () => {
    const t = await harness();
    t.state.selected = new Set(['v1', 'v2']);
    const convs = [
      { ...readyRow('v1'), viewed_at: '2026-10-18T05:30:00.000Z' },
      { ...readyRow('v2'), viewed_at: '2026-10-18T05:30:00.000Z' },
    ];
    const bar = t.bulkBar(convs);
    const mark = buttonByLabel(bar, 'Mark as read');
    assert.ok(mark, 'the action still renders');
    assert.equal(isDisabled(mark!), true, 'nothing to mark — the button says so');
    mark!.handlers.click![0]!();
    await t.flush();
    assert.equal(t.apiCalls.length, 0, 'a disabled click posts nothing');
  });

  it('plain list over failed ids: Retry all / Cancel all / Select, and Select opens an empty selection', async () => {
    const t = await harness();
    const bar = t.bulkBar(['f1', 'f2']);
    assert.equal(bar.getAttribute('aria-label'), 'Failed conversations');
    assert.ok(rowText(bar).includes('2 failed'));
    for (const label of ['Retry all', 'Cancel all', 'Select']) {
      assert.ok(buttonByLabel(bar, label), label + ' renders on the plain bar');
    }
    t.state.selected = null;
    buttonByLabel(bar, 'Select')!.handlers.click![0]!();
    assert.deepEqual([...t.state.selected!], [], 'an empty Set — any row may join');
    assert.equal(t.renders.length, 1);
  });
});

describe('markConversationsRead (real slice, stub api)', () => {
  it('all posts fail: one plain notice, selection ends like its siblings, viewPosts keys drop', async () => {
    const t = await harness();
    t.state.selected = new Set(['a', 'b']);
    t.pushApi(new t.ApiError(500, 'boom'), new t.ApiError(500, 'boom'));
    await t.markConversationsRead([readyRow('a'), readyRow('b')]);
    await t.flush();
    assert.equal(t.apiCalls.length, 2);
    assert.deepEqual(t.notices, ['Could not mark those as read — try again in a moment.']);
    assert.equal(t.state.selected, null,
      'the mark ends selection on every completed run — retry all and cancel all do the same');
    assert.equal(t.viewPosts.size, 0, 'failed posts drop their viewPosts registration');
    assert.deepEqual(t.refreshed, [1], 'the refresh still runs — the list state is the truth');
  });

  it('partial failure: the notice says how many of how many, selection ends', async () => {
    const t = await harness();
    t.state.selected = new Set(['a', 'b']);
    t.pushApi({ ok: true, changed: true, viewed_at: '2026-10-18T05:30:00.000Z' });
    t.pushApi(new t.ApiError(500, 'boom'));
    await t.markConversationsRead([readyRow('a'), readyRow('b')]);
    await t.flush();
    assert.deepEqual(t.notices, ['Marked 1 of 2 as read. The rest could not be marked.']);
    assert.equal(t.state.selected, null);
  });

  it('a session-expired post goes silent — no notice, no refresh, selection untouched', async () => {
    const t = await harness();
    t.state.selected = new Set(['a', 'b']);
    t.pushApi(new t.ApiError(401, 'expired'));
    t.pushApi({ ok: true, changed: true, viewed_at: '2026-10-18T05:30:00.000Z' });
    await t.markConversationsRead([readyRow('a'), readyRow('b')]);
    await t.flush();
    assert.equal(t.notices.length, 0);
    assert.deepEqual(t.refreshed, [], 'no refresh once the session is gone');
    assert.deepEqual([...t.state.selected!], ['a', 'b']);
    assert.ok(!t.viewPosts.has('a|2026-10-18T05:00:00.000Z'), 'the 401 key dropped');
    assert.ok(t.viewPosts.has('b|2026-10-18T05:00:00.000Z'), 'the succeeded key stays registered');
  });
});

// ---------------------------------------------------------------------------
// renderListBody placement — real slice, stub DOM
// ---------------------------------------------------------------------------

interface ListHarness {
  state: { conversations: unknown[]; total: number; selected: Set<string> | null };
  placed: unknown[];
  renderListBody: () => void;
}

/** The list sandbox: real renderListBody slice; conversationRow renders a
 *  plain marker per conversation, the two bulk bars render tagged markers,
 *  and the #list-rows element captures what was rendered. */
async function listHarness(conversations: unknown[], selected: Set<string> | null): Promise<ListHarness> {
  const slices = sliceFn(src, 'renderListBody');
  const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as FunctionConstructor;
  const factory = new AsyncFunction(
    'document', 'h', 'state', 'topBar', 'viewSwitch', 'emptyBlock', 'conversationRow', 'bulkBar', 'readyBulkBar',
    `${slices}\nreturn { renderListBody };`,
  );
  const h = makeH();
  const rowsEl = h('div', { id: 'list-rows' });
  const fakeDoc = {
    getElementById: (id: string) => (id === 'list-rows' ? rowsEl : null),
  };
  const state = { conversations, total: conversations.length + 5, selected };
  const built = await factory(
    fakeDoc, h, state,
    () => h('div', {}, 'topbar'), // topBar
    () => h('div', {}, 'switch'), // viewSwitch
    () => h('div', {}, 'empty'), // emptyBlock
    (c: { conversation_id: string }) => ({ marker: 'row', id: c.conversation_id }),
    (rows: unknown[]) => ({ marker: state.selected !== null ? 'selection-bar' : 'failed-bar', rows }),
    (rows: unknown[]) => ({ marker: 'ready-bar', rows }),
  ) as { renderListBody: () => void };
  built.renderListBody(); // render once — the arms read the settled tree
  return { state, placed: rowsEl.children, renderListBody: built.renderListBody };
}

/** The bands NEST their rows inside .rows-group divs — walk the tree and
 *  read off the marker/id sequence the operator sees top to bottom. */
function flatSequence(nodes: unknown[]): string[] {
  const out: string[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== 'object') return;
    const el = n as { marker?: string; id?: string; children?: unknown[] };
    if (el.marker && el.id) { out.push(el.id); return; } // a row: named by its id
    if (el.marker) { out.push(el.marker); return; }
    if (el.id) { out.push(el.id); return; }
    for (const c of el.children ?? []) walk(c);
  };
  for (const n of nodes) walk(n);
  return out;
}

describe('renderListBody — bar placement (real slice, stub DOM)', () => {
  const live = (id: string, status: string) => ({ conversation_id: id, status, band: 'live' });
  const history = (id: string, status: string) => ({ conversation_id: id, status, band: 'history' });

  it('plain list: failed bar above the first failed row, ready bar above the first ready row', async () => {
    const convs = [
      live('f1', 'failed'),
      live('f2', 'failed'),
      live('r1', 'ready'),
      live('r2', 'ready'),
      live('r3', 'ready'),
      history('v1', 'viewed'),
    ];
    const t = await listHarness(convs, null);
    const seq = flatSequence(t.placed);
    assert.deepEqual(seq, [
      'failed-bar', 'f1', 'f2',
      'ready-bar', 'r1', 'r2', 'r3',
      'v1',
    ]);
  });

  it('no ready bar with a single Ready row', async () => {
    const t = await listHarness([live('r1', 'ready'), live('v1', 'viewed')], null);
    const seq = flatSequence(t.placed);
    assert.ok(!seq.includes('ready-bar'), 'one ready row renders no bulk bar');
    assert.deepEqual(seq, ['r1', 'v1']);
  });

  it('selection mode: ONE bar heads the body and the in-band bars stand down', async () => {
    const convs = [
      live('f1', 'failed'),
      live('f2', 'failed'),
      live('r1', 'ready'),
      live('r2', 'ready'),
      history('v1', 'viewed'),
    ];
    const t = await listHarness(convs, new Set<string>());
    const seq = flatSequence(t.placed);
    assert.deepEqual(seq, [
      'selection-bar', 'f1', 'f2', 'r1', 'r2',
      'v1',
    ], 'the selection bar precedes every row, live and history band alike');
  });

  it('selection mode over an empty live band still gets its bar', async () => {
    const t = await listHarness([history('v1', 'viewed'), history('v2', 'concluded')], new Set<string>());
    const seq = flatSequence(t.placed);
    assert.deepEqual(seq, ['selection-bar', 'v1', 'v2'],
      'the hoisted bar is not tied to the live band');
  });
});
