/**
 * W4 WP-3 commands-palette UI pins (spec plans/2026-09-27-telegram-optional-
 * channel-W4-SPEC.md §1.12 + the WP-3 block): the PWA "Commands" topbar button
 * and its bottom sheet — the client half of /api/v1/commands.
 *
 * Two layers, the appjs-provider-label / answer-provenance idioms combined:
 *
 *   Source pins a–g (frozen strings + wiring):
 *     a. `'/commands'` appears at BOTH call sites (the GET on open and the
 *        POST on press);
 *     b. `crypto.randomUUID()` mints the client_id per press;
 *     c. the four notice strings + the unavailable fallback are verbatim;
 *     d. the topNavActions button sits BEFORE sign-out, carries
 *        aria-label/title 'Commands', and its onclick is openCommandsSheet;
 *     e. the POST body is JSON.stringify over exactly {name, client_id};
 *     f. sw.js SHELL_CACHE carries the current shell version (kept in step
 *        with the shell twins; last re-pinned vi-5d9565963888, v115);
 *     g. every new *Icon( call passes 'currentColor'.
 *
 *   Behavioural arms run the REAL sliced functions (openCommandsSheet /
 *   loadCommandsRows / sendCommand / closeSheet) inside `new Function`
 *   against a stub DOM — sheet shape, GET→rows render, the disabled-while-
 *   flying row, the same-client_id transient retry, and each notice branch.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const APP_JS = join(PKG_ROOT, 'public', 'app.js');
const SW_JS = join(PKG_ROOT, 'public', 'sw.js');

// ---------------------------------------------------------------------------
// Source pins (a–g)
// ---------------------------------------------------------------------------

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

describe('command palette UI — source pins (spec WP-3 a–g)', () => {
  it('a: both /commands call sites exist (GET on open, POST on press)', () => {
    const hits = src.match(/api\('\/commands'/g) ?? [];
    assert.ok(hits.length >= 2, `expected >= 2 api('/commands' call sites, found ${hits.length}`);
    assert.ok(sliceFn(src, 'loadCommandsRows').includes("api('/commands')"), 'GET site in loadCommandsRows');
    assert.ok(sliceFn(src, 'sendCommand').includes("api('/commands', { method: 'POST'"), 'POST site in sendCommand');
  });

  it('b: crypto.randomUUID() mints the per-press client_id', () => {
    assert.ok((src.match(/crypto\.randomUUID\(\)/g) ?? []).length >= 1, 'crypto.randomUUID() missing');
    assert.ok(sliceFn(src, 'sendCommand').includes('const client_id = crypto.randomUUID();'),
      'client_id must be minted inside sendCommand — once per press, before the send closure');
  });

  it('c: the four notices + the unavailable fallback are verbatim', () => {
    for (const s of [
      "' started — the result follows on its own when it finishes.'",
      "'Already sent — it is still running.'",
      "'Too many at once — give it a minute and try again.'",
      "'Could not start that — try again in a moment.'",
      '"Commands aren\'t available on this install"',
    ]) {
      assert.ok(src.includes(s), `missing verbatim string: ${s}`);
    }
    // Success notice composes label + suffix (label verbatim from GET).
    assert.ok(src.includes("showNotice(cmd.label + ' started"), 'success notice must compose the GET label verbatim');
  });

  it('d: the topNavActions button is before sign-out, labelled Commands, wired to openCommandsSheet', () => {
    const nav = sliceFn(src, 'topNavActions');
    const commandsAt = nav.indexOf("'aria-label': 'Commands'");
    const signoutAt = nav.indexOf("'aria-label': 'Sign out'");
    assert.ok(commandsAt !== -1, "topNavActions button missing aria-label 'Commands'");
    assert.ok(signoutAt !== -1, 'sign-out button not found');
    assert.ok(commandsAt < signoutAt, 'Commands button must sit BEFORE sign-out');
    assert.ok(nav.includes("title: 'Commands'"), "button missing title 'Commands'");
    assert.ok(nav.includes('onclick: openCommandsSheet'), 'button onclick must be openCommandsSheet');
    assert.ok(nav.includes("commandIcon(16, 'currentColor')"), 'button glyph is commandIcon(16, currentColor)');
    assert.ok(src.includes('function openCommandsSheet('), 'openCommandsSheet is not defined');
    // The sheet itself: dialog semantics + the frozen pill header.
    const sheet = sliceFn(src, 'openCommandsSheet');
    for (const s of ["'aria-label': 'Commands'", "role: 'dialog'", "'aria-modal': 'true'",
      "'Commands'", "'system actions'", 'menu-rows', 'pill-row']) {
      assert.ok(sheet.includes(s), `openCommandsSheet missing ${s}`);
    }
  });

  it('e: the POST body is JSON.stringify over exactly {name, client_id}', () => {
    assert.ok(src.includes('JSON.stringify({ name, client_id })'),
      'POST body must be JSON.stringify({ name, client_id }) — no extra fields');
    // And no other JSON.stringify in sendCommand smuggles extra keys.
    const sendSlice = sliceFn(src, 'sendCommand');
    const stringifies = sendSlice.match(/JSON\.stringify\(\s*\{[^}]*\}\s*\)/g) ?? [];
    assert.equal(stringifies.length, 1, `expected exactly one JSON.stringify object literal in sendCommand, found ${stringifies.length}`);
  });

  it('f: sw.js SHELL_CACHE stays in step with app.js SHELL_VERSION (installed PWAs re-fetch)', () => {
    const sw = readFileSync(SW_JS, 'utf8');
    const app = readFileSync(APP_JS, 'utf8');
    const declared = /const SHELL_CACHE = 'voice-inbox-shell-(v\d+)';/.exec(sw);
    assert.ok(declared, 'SHELL_CACHE declaration not found in sw.js');
    assert.ok(
      app.includes(`const SHELL_VERSION = '${declared[1]}';`),
      `app.js SHELL_VERSION does not match sw.js SHELL_CACHE (${declared[1]})`
    );
    assert.ok(!sw.includes('voice-inbox-shell-v107'), 'stale v107 reference remains in sw.js');
  });

  it('g: every commandIcon call passes literal currentColor', () => {
    const calls = src.match(/commandIcon\(\s*\d+\s*,\s*([^,)]+?)\s*[,)]/g) ?? [];
    assert.ok(calls.length >= 2, `expected the button + sheet-row commandIcon calls, found ${calls.length}`);
    for (const call of calls) {
      assert.ok(call.includes("'currentColor'"), `${call} must pass 'currentColor'`);
    }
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
  isConnected: boolean;
  focused: boolean;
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
      isConnected: true,
      focused: false,
      disabled: false,
      setAttribute(k: string, v: string) { node.attrsMap.set(k, String(v)); },
      getAttribute(k: string) { return node.attrsMap.has(k) ? String(node.attrsMap.get(k)) : null; },
      addEventListener(k: string, fn: (e?: unknown) => void) { (node.handlers[k] ??= []).push(fn); },
      append(...kids: unknown[]) { node.children.push(...(kids.flat(Infinity) as unknown[])); },
      replaceChildren(...kids: unknown[]) { node.children = kids.flat(Infinity) as unknown[]; },
      remove() { node.isConnected = false; },
      focus() { node.focused = true; },
      querySelector(sel: string) {
        const wanted = sel.startsWith('#') ? sel.slice(1) : null;
        const walk = (n: FakeEl): FakeEl | null => {
          for (const c of n.children) {
            const el = c as FakeEl;
            if (!el || typeof el !== 'object' || !Array.isArray(el.children)) continue;
            if (wanted !== null && (el.attrsMap.get('id') === wanted || el.attrs.id === wanted)) return el;
            const hit = walk(el);
            if (hit) return hit;
          }
          return null;
        };
        return walk(node);
      },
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

interface ApiCall { path: string; opts: Record<string, unknown> }
interface PaletteHarness {
  openCommandsSheet: () => void;
  sendCommand: (row: FakeEl, cmd: { name: string; label: string }, sheet: FakeEl) => Promise<void>;
  ApiError: new (status: number, message: string) => Error & { status: number };
  sheetEl: () => FakeEl | null;
  scrimEl: () => FakeEl | null;
  apiCalls: ApiCall[];
  notices: string[];
  appended: unknown[][];
  triggerEl: FakeEl;
  bodyEl: FakeEl;
  /** Queue api() results: a plain value resolves, an Error throws, a function
   *  is invoked (its return resolves — use it for pending promises or throws
   *  that must reference the factory's ApiError). */
  pushApi: (...results: unknown[]) => void;
  flush: () => Promise<void>;
}

/** Builds the real-function sandbox: slices execute verbatim; only the DOM /
 *  network neighbours are stubs. `queue` holds canned api() results — a plain
 *  value resolves, an Error throws, a function is invoked (its return
 *  resolves — use it for pending promises or throws that need ApiError). */
async function paletteApi(): Promise<PaletteHarness> {
  const apiErrorSrc = /class ApiError extends Error \{[\s\S]*?\n\}/.exec(src)?.[0];
  assert.ok(apiErrorSrc, 'ApiError class not found in app.js');
  const slices = ['openCommandsSheet', 'commandsSheetBody', 'diagnosticsRow', 'loadCommandsRows', 'sendCommand', 'closeSheet']
    .map((n) => sliceFn(src, n)).join('\n');
  // AsyncFunction: the slices contain `await` (loadCommandsRows/sendCommand
  // are async in app.js) — a plain `new Function` body rejects them at parse.
  const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as FunctionConstructor;
  const factory = new AsyncFunction(
    'document', 'h', 'api', 'crypto', 'commandIcon', 'showNotice', 'armSheetKeyboard', 'clientLogSendNow',
    `let sheetEl = null, scrimEl = null, sheetTrigger = null, sheetKeyHandler = null, preservedComposerEl = null;\n` +
    // closeSheet's composer guard (2026-10-24 unified composer) reads these —
    // a plain commands sheet leaves both empty, exactly like a quiet page.
    `const state = { composer: null }; let composerUi = null;\n` +
    `${apiErrorSrc}\n${slices}\n` +
    `return { openCommandsSheet, sendCommand, ApiError,` +
    `  sheetEl: () => sheetEl, scrimEl: () => scrimEl };`,
  );

  const apiCalls: ApiCall[] = [];
  const notices: string[] = [];
  const appended: unknown[][] = [];
  const h = makeH();
  const triggerEl = h('button', {}, 'trigger');
  const bodyEl = h('body', {}) as FakeEl;
  bodyEl.append = (...kids: unknown[]) => { appended.push(kids); bodyEl.children.push(...kids); };
  const queue: Array<() => unknown> = [];
  // ApiError is only constructible after the factory runs — defer via closure.
  let ApiErrorCls: PaletteHarness['ApiError'];
  const api = (path: string, opts: Record<string, unknown> = {}) => {
    apiCalls.push({ path, opts });
    const next = queue.shift();
    if (!next) throw new Error(`api('${path}') with an empty stub queue`);
    return Promise.resolve().then(next as () => unknown);
  };
  const fakeDoc = {
    activeElement: triggerEl,
    body: bodyEl,
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const exposed = await factory(
    fakeDoc, h, api,
    { randomUUID: (() => { let n = 0; return () => `uuid-${++n}`; })() },
    () => h('svg', {}), // commandIcon stub — glyph paths are not the unit under test
    (text: string) => notices.push(text),
    () => {},
    async () => true, // clientLogSendNow stub — upload path is not the unit under test
  ) as Omit<PaletteHarness, 'apiCalls' | 'notices' | 'appended' | 'triggerEl' | 'bodyEl' | 'pushApi' | 'flush'>;
  ApiErrorCls = exposed.ApiError;
  return {
    ...exposed,
    ApiError: ApiErrorCls,
    apiCalls, notices, appended, triggerEl, bodyEl,
    pushApi: (...results: unknown[]) => {
      for (const r of results) {
        if (r instanceof Error) queue.push(() => { throw r; });
        else if (typeof r === 'function') queue.push(r as () => unknown);
        else queue.push(() => r);
      }
    },
    flush: async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); },
  };
}

const GET_BODY = {
  ok: true,
  commands: [
    { name: 'commit', label: 'Commit pending changes' },
    { name: 'push', label: 'Publish (merge now, main tonight)' },
    { name: 'push-public', label: 'Push the public mirror' },
    { name: 'investigate-flagged', label: 'Investigate flagged changes' },
  ],
};

describe('openCommandsSheet (real slices, stub DOM)', () => {
  it('builds the scrim + dialog sheet with the frozen pill header', async () => {
    const t = await paletteApi();
    t.pushApi(GET_BODY);
    t.openCommandsSheet();
    await t.flush();
    const sheet = t.sheetEl()!;
    const scrim = t.scrimEl()!;
    assert.ok(sheet && scrim, 'scrim + sheet mounted');
    assert.equal(sheet.getAttribute('role'), 'dialog');
    assert.equal(sheet.getAttribute('aria-modal'), 'true');
    assert.equal(sheet.getAttribute('aria-label'), 'Commands');
    const text = rowText(sheet);
    assert.ok(text.includes('Commands'), 'pill renders Commands');
    assert.ok(text.includes('system actions'), 'secondary caption rendered');
    assert.deepEqual(t.appended[0] && t.appended[0].length, 2, 'scrim + sheet appended to body');
  });

  it('GET /commands renders one .menu-row per {name,label}', async () => {
    const t = await paletteApi();
    t.pushApi(GET_BODY);
    t.openCommandsSheet();
    await t.flush();
    assert.deepEqual(t.apiCalls.map((c) => c.path), ['/commands']);
    const body = t.sheetEl()!.querySelector('#commands-sheet-body')!;
    const rows = body.children.filter((c) => (c as FakeEl).attrsMap.get('class') === 'menu-row');
    assert.equal(rows.length, 5, 'diagnostics row + 4 server rows');
    const labels = rows.map((r) => rowText(r as FakeEl));
    assert.deepEqual(labels, ['Send diagnostics to support', 'Commit pending changes', 'Publish (merge now, main tonight)', 'Push the public mirror', 'Investigate flagged changes']);
    for (const r of rows) assert.equal((r as FakeEl).tag, 'button', 'each command row is a button');
  });

  it('the diagnostics row is the first row in both the success and the fallback branch', async () => {
    for (const reply of [GET_BODY, new Error('network down')]) {
      const t = await paletteApi();
      t.pushApi(reply);
      t.openCommandsSheet();
      await t.flush();
      const first = t.sheetEl()!.querySelector('#commands-sheet-body')!.children[0] as FakeEl;
      assert.equal(first.tag, 'button');
      assert.equal(first.attrsMap.get('class'), 'menu-row');
      assert.equal(rowText(first), 'Send diagnostics to support');
    }
  });

  it('GET failure renders the verbatim fallback row', async () => {
    const t = await paletteApi();
    t.pushApi(new Error('network down')); // a non-401 failure → the fallback branch
    t.openCommandsSheet();
    await t.flush();
    const body = t.sheetEl()!.querySelector('#commands-sheet-body')!;
    assert.ok(rowText(body).includes("Commands aren't available on this install"),
      `fallback text missing — got: ${rowText(body)}`);
  });
});

describe('sendCommand (real slices, stub DOM)', () => {
  const PUSH = { name: 'push', label: 'Publish (merge now, main tonight)' };

  it('200: POSTs {name,client_id} only, closes the sheet, notices the verbatim label', async () => {
    const t = await paletteApi();
    // Open the real sheet first so sheetEl === sheet inside sendCommand's guard.
    t.pushApi(GET_BODY);
    t.openCommandsSheet();
    await t.flush();
    const realSheet = t.sheetEl()!;
    const realRow = (realSheet.querySelector('#commands-sheet-body')!.children[1]) as FakeEl;
    t.pushApi({ ok: true, command: 'push', ref_id: 's-aaaaaaaaaaaa', status: 'started' });
    await t.sendCommand(realRow, PUSH, realSheet);
    const post = t.apiCalls.find((c) => c.opts && c.opts.method === 'POST')!;
    assert.ok(post, 'POST issued');
    const payload = JSON.parse(String(post.opts.body));
    assert.deepEqual(Object.keys(payload).sort(), ['client_id', 'name'], 'POST body carries exactly name + client_id');
    assert.equal(payload.name, 'push');
    assert.match(payload.client_id, /^uuid-\d+$/);
    assert.equal(t.sheetEl(), null, 'sheet closed on success');
    assert.deepEqual(t.notices, ['Publish (merge now, main tonight) started — the result follows on its own when it finishes.']);
  });

  it('disables the row while the POST is in flight and re-enables on failure', async () => {
    const t = await paletteApi();
    t.pushApi(GET_BODY);
    t.openCommandsSheet();
    await t.flush();
    const sheet = t.sheetEl()!;
    const row = sheet.querySelector('#commands-sheet-body')!.children[1] as FakeEl;
    let release!: () => void;
    const pending = new Promise<void>((r) => { release = r; });
    // A queued thunk that stays unresolved until released — the in-flight arm.
    t.pushApi(() => pending.then(() => ({ ok: true, status: 'started' })));
    const flying = t.sendCommand(row, PUSH, sheet);
    assert.equal(row.disabled, true, 'row disabled while flying');
    release();
    await flying;
    assert.equal(t.sheetEl(), null);
  });

  it('transient fetch failure retries ONCE with the SAME client_id', async () => {
    const t = await paletteApi();
    t.pushApi(GET_BODY);
    t.openCommandsSheet();
    await t.flush();
    const sheet = t.sheetEl()!;
    const row = sheet.querySelector('#commands-sheet-body')!.children[1] as FakeEl;
    // ApiError(0) = network failure → the sheet's own retry resends same id.
    t.pushApi(() => { throw new t.ApiError(0, 'net'); }, { ok: true, status: 'started' });
    await t.sendCommand(row, PUSH, sheet);
    const posts = t.apiCalls.filter((c) => c.opts && c.opts.method === 'POST');
    assert.equal(posts.length, 2, 'one retry after the transient failure');
    const first = JSON.parse(String(posts[0].opts.body));
    const second = JSON.parse(String(posts[1].opts.body));
    assert.equal(first.client_id, second.client_id, 'the SAME client_id is resent');
    assert.equal(second.name, 'push');
    assert.deepEqual(t.notices, ['Publish (merge now, main tonight) started — the result follows on its own when it finishes.']);
  });

  it('409 → already-running notice; 429 → rate notice; 500/other → retry notice; each leaves the sheet open and the row re-enabled', async () => {
    for (const [status, expected] of [
      [409, 'Already sent — it is still running.'],
      [429, 'Too many at once — give it a minute and try again.'],
      [500, 'Could not start that — try again in a moment.'],
    ] as const) {
      const t = await paletteApi();
      t.pushApi(GET_BODY);
      t.openCommandsSheet();
      await t.flush();
      const sheet = t.sheetEl()!;
      const row = sheet.querySelector('#commands-sheet-body')!.children[1] as FakeEl;
      t.pushApi(() => { throw new t.ApiError(status, 'x'); });
      await t.sendCommand(row, PUSH, sheet);
      assert.deepEqual(t.notices, [expected], `status ${status}`);
      assert.equal(row.disabled, false, `row re-enabled after ${status}`);
      assert.ok(t.sheetEl() === sheet, `sheet stays open after ${status}`);
      const posts = t.apiCalls.filter((c) => c.opts && c.opts.method === 'POST');
      assert.equal(posts.length, 1, 'no retry on a definitive server answer');
    }
  });

  it('two consecutive network failures land the retry notice (not a double-resend loop)', async () => {
    const t = await paletteApi();
    t.pushApi(GET_BODY);
    t.openCommandsSheet();
    await t.flush();
    const sheet = t.sheetEl()!;
    const row = sheet.querySelector('#commands-sheet-body')!.children[1] as FakeEl;
    t.pushApi(() => { throw new t.ApiError(0, 'net1'); }, () => { throw new t.ApiError(0, 'net2'); });
    await t.sendCommand(row, PUSH, sheet);
    const posts = t.apiCalls.filter((c) => c.opts && c.opts.method === 'POST');
    assert.equal(posts.length, 2, 'exactly one retry, then it gives up');
    const first = JSON.parse(String(posts[0].opts.body));
    const second = JSON.parse(String(posts[1].opts.body));
    assert.equal(first.client_id, second.client_id);
    assert.deepEqual(t.notices, ['Could not start that — try again in a moment.']);
  });

  it('a fresh press mints a FRESH client_id (per-press nonce, never reused)', async () => {
    const t = await paletteApi();
    t.pushApi(GET_BODY);
    t.openCommandsSheet();
    await t.flush();
    const sheet = t.sheetEl()!;
    const row = sheet.querySelector('#commands-sheet-body')!.children[1] as FakeEl;
    t.pushApi(() => { throw new t.ApiError(409, 'x'); });
    await t.sendCommand(row, PUSH, sheet);
    t.pushApi({ ok: true, status: 'started' });
    await t.sendCommand(row, PUSH, sheet);
    const posts = t.apiCalls.filter((c) => c.opts && c.opts.method === 'POST');
    const ids = posts.map((p) => JSON.parse(String(p.opts.body)).client_id);
    assert.equal(new Set(ids).size, ids.length, `each press mints its own client_id — got ${ids.join(', ')}`);
  });
});
