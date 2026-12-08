/**
 * The sign-in card resolves its link AT TAP TIME (sign-in card wave,
 * 2026-09-28; spec `plans/2026-09-28-signin-card-evergreen-SPEC.md`).
 *
 * The regression this pins: the card used to render `params.auth_url` into an
 * `<a href>` captured at RENDER time. A provider link lives about a minute; a
 * card lives up to `widget_expires_seconds` — so the operator tapped a dead
 * URL and got a provider error page with no way back. Worse, an `expired` card
 * rendered the bare line "This question expired." with no action at all, and
 * 29 of 30 live sign-in cards were expired. A sign-in card must never render
 * without a forward action, and the link must come from the server when it is
 * tapped.
 *
 * HOW THIS SUITE WORKS: `public/app.js` is a classic script served raw — no
 * bundler, no jsdom dependency in this package (the answer-shapes.test.ts /
 * worklog-steps.test.ts precedent). The REAL function sources are sliced out
 * of app.js and executed against a minimal DOM recorder plus a stubbed
 * `api`/`window`/`location`. Every slice asserts its anchor marker, so a rename
 * surfaces as a clear failure instead of a silently-empty slice (the
 * inline-links.test.ts lesson).
 *
 * The route half (`src/routes.ts`) is asserted through the REAL router with a
 * real ledger, and — since 2026-09-29 — through the REAL `pa/dist` link
 * refresh too, because the two packages' shapes only line up in a built tree
 * (the `bridge-writer` → pa/dist import precedent: a fresh worktree without a
 * built pa/dist already breaks this package's tests, and the failure is a loud
 * 503, not a silent pass). The pa-side unit tests live in
 * `pa/tests/auth-link-refresh.test.ts`.
 *
 * WHY TWO OF THE ORIGINAL ROUTE CASES COULD NOT FAIL (2026-09-29, keep this
 * paragraph — the next verifier must not re-derive it): both the "another
 * tenant ⇒ 404" case and the "any method but POST ⇒ 405" case answer from a
 * request that never reaches the happy path. With the WHOLE ROUTE DELETED, the
 * router still answers 404 for an unknown path, so a 404 assertion cannot tell
 * a working gate from an absent one; and pa's own `refreshAuthLink` tenant
 * check returns the SAME `unknown-request` the route maps to 404, so a
 * cross-tenant 404 cannot tell the route's gate from pa's or from no gate at
 * all. The suite now proves the route with a request that only the route can
 * satisfy: a real 200 `refreshed` body over a real ledger, and — for the
 * tenant gate — a pa side stubbed to an answer the route would have to turn
 * into 404, with a call counter proving pa was never reached.
 */

import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter, __setPaLinkLivenessForTests, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createInputRequest, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const REPO_ROOT = join(PKG_ROOT, '..', '..');
const APP_JS = join(PKG_ROOT, 'public', 'app.js');

/** The two pa/dist modules the route lazily requires. Both are CommonJS, and
 *  the route's `createRequire` shares this process's module cache — so
 *  swapping an export here is exactly what the route sees. */
const nodeRequire = createRequire(import.meta.url);
const PA_LINK_REFRESH = join(REPO_ROOT, 'pa', 'dist', 'src', 'lib', 'auth', 'link-refresh.js');
const PA_AUTO_RELOGIN = join(REPO_ROOT, 'pa', 'dist', 'src', 'lib', 'auth', 'auto-relogin.js');

/** Swap one export of a pa/dist module for the duration of `fn`, then put it
 *  back. A missing module throws HERE with its own path — loudly, never as a
 *  silently-green test. */
async function withPaExport<T>(
  path: string,
  key: string,
  impl: (...args: any[]) => any,
  fn: () => Promise<T>
): Promise<T> {
  const mod = nodeRequire(path) as Record<string, any>;
  const original = mod[key];
  mod[key] = impl;
  try {
    return await fn();
  } finally {
    mod[key] = original;
  }
}

// ---------------------------------------------------------------------------
// Minimal DOM recorder — the property surface app.js's h() and the sign-in
// path touch: className/dataset/attrs, listeners, append, replaceChildren,
// a class-scoped querySelector (widgetError removes its previous line), and
// the `disabled`/`value` fields the controls read.
// ---------------------------------------------------------------------------

interface MockEl {
  tagName: string;
  nodeType: number;
  className: string;
  attrs: Record<string, string>;
  children: unknown[];
  dataset: Record<string, string>;
  style: Record<string, string>;
  hidden: boolean;
  value: string;
  disabled: boolean;
  removed: boolean;
  parent: MockEl | null;
  listeners: Record<string, Array<(e?: unknown) => void>>;
  setAttribute: (k: string, v: string) => void;
  addEventListener: (t: string, fn: (e?: unknown) => void) => void;
  append: (...kids: unknown[]) => void;
  replaceChildren: (...kids: unknown[]) => void;
  querySelector: (sel: string) => MockEl | null;
  remove: () => void;
  click: () => Promise<void> | void;
}

function makeEl(tag: string): MockEl {
  const el: MockEl = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    className: '',
    attrs: {},
    children: [],
    dataset: {},
    style: {},
    hidden: false,
    value: '',
    disabled: false,
    removed: false,
    parent: null,
    listeners: {},
    setAttribute(k, v) {
      el.attrs[k] = String(v);
      if (k === 'hidden') el.hidden = true;
    },
    addEventListener(t, fn) {
      (el.listeners[t] ||= []).push(fn);
    },
    append(...kids) {
      for (const kid of kids) {
        if (kid === null || kid === undefined || kid === false) continue;
        const node = (kid as MockEl);
        if (node && typeof node === 'object') node.parent = el;
        el.children.push(kid);
      }
    },
    replaceChildren(...kids) {
      el.children = [];
      el.append(...kids);
    },
    querySelector(sel) {
      const cls = sel.replace(/^\./, '');
      let hit: MockEl | null = null;
      const walk = (v: unknown): void => {
        if (hit || !v || typeof v !== 'object') return;
        const n = v as MockEl;
        if (!Array.isArray(n.children)) return;
        if (String(n.className || '').split(/\s+/).includes(cls)) { hit = n; return; }
        for (const c of n.children) walk(c);
      };
      walk(el);
      return hit;
    },
    remove() {
      el.removed = true;
      if (el.parent) {
        const i = el.parent.children.indexOf(el);
        if (i !== -1) el.parent.children.splice(i, 1);
      }
    },
    async click() {
      for (const fn of el.listeners['click'] ?? []) await fn({ preventDefault() {} });
    },
  };
  return el;
}

function makeDoc() {
  return {
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: () => null,
    querySelector: () => null,
    hidden: false,
  };
}

/** All rendered text, depth-first (h() nests text nodes and elements).
 *  Accepts a node OR the array of nodes a turn renders. */
function textOf(node: unknown): string {
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (node === null || node === undefined || node === false) return '';
  const n = node as { nodeType?: number; textContent?: string; children?: unknown[] };
  if (n.nodeType === 3) return n.textContent ?? '';
  if (Array.isArray(n.children)) return n.children.map(textOf).join(' ');
  return '';
}

/** Every descendant element (the root(s) included). Accepts a node or an
 *  array of nodes — renderTurnContent returns an array of them. */
function allEls(node: unknown, out: MockEl[] = []): MockEl[] {
  if (Array.isArray(node)) {
    for (const c of node) allEls(c, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  const n = node as MockEl;
  if (!Array.isArray(n.children)) return out;
  out.push(n);
  for (const c of n.children) allEls(c, out);
  return out;
}

function buttonsIn(node: unknown): MockEl[] {
  return allEls(node).filter((e) => e.tagName === 'BUTTON');
}

function anchorsIn(node: unknown): MockEl[] {
  return allEls(node).filter((e) => e.tagName === 'A');
}

/** Every attribute/text value in the tree — the stale-URL sweep. Walks the
 *  recorder's own fields (the parent back-links make JSON.stringify throw). */
function surfaceText(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const c of node) surfaceText(c, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  const n = node as MockEl & { textContent?: string };
  if (n.nodeType === 3) { out.push(String(n.textContent ?? '')); return out; }
  if (!Array.isArray(n.children)) return out;
  out.push(String(n.className || ''), ...Object.values(n.attrs), ...Object.values(n.dataset), n.value ?? '');
  for (const c of n.children) surfaceText(c, out);
  return out;
}

/** Sliced-function extraction, mirroring inline-links.test.ts: from
 *  `function <name>(` to the NEXT top-level `function `. Every call asserts a
 *  marker unique to the body, so a silently-empty or wrong-region slice fails
 *  loudly instead of passing vacuously.
 *
 *  The search walks BACK over the `async ` prefix: slicing an async function
 *  from the `function` keyword alone emits its `await`s into a non-async
 *  function, which is a SyntaxError inside `new Function` — the sandbox then
 *  fails to construct at all (found and fixed 2026-09-29). */
function sliceFn(src: string, name: string, marker: string): string {
  const at = src.indexOf(`function ${name}(`);
  assert.notEqual(at, -1, `${name} not found in public/app.js`);
  const before = src.slice(Math.max(0, at - 6), at);
  const start = before.endsWith('async ') ? at - 'async '.length : at;
  const rest = src.slice(start);
  const m = /\nfunction \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  const slice = rest.slice(0, end);
  assert.ok(slice.includes(marker), `${name} slice looks wrong: missing marker ${JSON.stringify(marker)}`);
  return slice;
}

// ---------------------------------------------------------------------------
// The app.js sandbox
// ---------------------------------------------------------------------------

interface ApiCall { path: string; method: string; }

interface SigninApp {
  renderSecretCard: (taskId: string, req: unknown) => MockEl;
  renderTurn: (task: unknown, conv: unknown) => MockEl[];
  apiCalls: ApiCall[];
  openCalls: Array<{ url: string; target: string; features: string }>;
  assignCalls: string[];
  refreshCount: () => number;
  setApiImpl: (impl: () => Promise<unknown>) => void;
  setPopupBlocked: (blocked: boolean) => void;
}

function loadSigninApp(): SigninApp {
  const src = readFileSync(APP_JS, 'utf8');
  const parts = [
    sliceFn(src, 'h', 'document.createElement'),
    sliceFn(src, 'parseParams', 'params_json'),
    sliceFn(src, 'providerLabel', "p === 'google'"),
    sliceFn(src, 'widgetError', 'widget-error-line'),
    sliceFn(src, 'resolveSignInLink', 'refresh-link'),
    sliceFn(src, 'settledSignInRow', 'Get a new link'),
    sliceFn(src, 'renderWidgetCard', "case 'secret'"),
    sliceFn(src, 'renderTurnContent', 'input_requests'),
    sliceFn(src, 'sourceMark', 'keyboardIcon'),
    sliceFn(src, 'micMark', 'svgEl'),
    sliceFn(src, 'keyboardIcon', 'svgEl'),
    sliceFn(src, 'skillMark', 'svgEl'),
    sliceFn(src, 'svgEl', 'createElementNS'),
    sliceFn(src, 'turnRequestLabel', 'system_turn'),
    sliceFn(src, 'turnText', 'Transcribing your recording'),
    sliceFn(src, 'messageFeedbackButton', 'Give feedback on this message'),
  ];
  const apiCalls: ApiCall[] = [];
  const openCalls: Array<{ url: string; target: string; features: string }> = [];
  const assignCalls: string[] = [];
  let apiImpl: () => Promise<unknown> = async () => ({ ok: true, status: 'refreshed', url: 'https://example.test/fresh' });
  let popupBlocked = false;
  let refreshes = 0;

  const stubApi = async (path: string, opts?: { method?: string }) => {
    apiCalls.push({ path, method: String((opts && opts.method) || 'GET') });
    return apiImpl();
  };

  const factory = new Function(
    'document',
    'window',
    'location',
    'api',
    'refreshConversation',
    'externalLinkIcon',
    'planeIcon',
    'submitAnswer',
    'markAnswered',
    // renderTurnContent's collaborators, stubbed to their empty answers so the
    // turn is EXACTLY the input_requests loop under test.
    'workBlock',
    'answerRegionParts',
    'answerRoutingLine',
    'answerProvenanceRow',
    'suggestedItemLabels',
    'isTerminal',
    'clockTime',
    'widgetTurn',
    'followUpRow',
    // Phase B WP-B19 (7c02176) added two more renderTurnContent collaborators
    // (the WAITING row: "if (isWaitingTask(task)) nodes.push(waitingActions(task))").
    // Stubbed like workBlock: the sign-in fixtures are awaiting_input tasks,
    // which the real predicate never answers true for, so false is the faithful
    // empty answer and the turn under test stays the input_requests loop.
    'isWaitingTask',
    'waitingActions',
    // The 2026-10-17 annotate wave (WP3) added two more renderTurnContent
    // collaborators — the answer container is wired for annotations and its
    // stored marks re-applied on every render. Stubbed like workBlock: the
    // fixtures carry no answer parts, so the wiring branch never runs; the
    // stubs are the faithful empty answers.
    'wireAnswerAnnotations',
    'applyAnswerMarks',
    'sourceMark',
    'micMark',
    'keyboardIcon',
    'skillMark',
    'svgEl',
    'turnRequestLabel',
    'turnText',
    'messageFeedbackButton',
    // messageFeedbackButton is SLICED real code and calls flagIcon at render
    // time (the flag glyph) — flagIcon itself is NOT sliced (its strokeIcon
    // chain pulls half the icon family in), so it arrives as a stub param.
    // NOTE: SVG_NS must NOT be a param — the h slice already carries
    // `const SVG_NS` in its body (the h slice ends where svgEl begins), and a
    // same-named param is a duplicate-declaration SyntaxError that kills the
    // whole sandbox for every suite.
    'flagIcon',
    // wireFeedbackGestures is renderTurnContent's long-press wiring helper —
    // called like wireAnswerAnnotations (wiring, not render output); the
    // faithful empty answer is a no-op.
    'wireFeedbackGestures',
    // Turn timing (2026-12-06): renderTurnContent consults the timing readout
    // at the answer seam. The fixtures carry no parsable stamps, so null is
    // the faithful empty answer for both (the turn under test stays the
    // input_requests loop).
    'turnTiming',
    'turnTimingLineNode',
    parts.join('\n') +
      '\n; return { renderWidgetCard, renderTurnContent };'
  );

  const app = factory(
    makeDoc(),
    {
      open: (url: string, target: string, features: string) => {
        openCalls.push({ url: String(url), target: String(target), features: String(features) });
        return popupBlocked ? null : { closed: false };
      },
    },
    {
      assign: (url: string) => { assignCalls.push(String(url)); },
      replace: (url: string) => { assignCalls.push(String(url)); },
    },
    stubApi,
    async () => { refreshes++; },
    (_size: number, _tone: string) => makeEl('svg'),  // externalLinkIcon
    (_size: number, _tone: string) => makeEl('svg'),  // planeIcon
    async () => ({ ok: true }),  // submitAnswer
    () => {},               // markAnswered
    // renderTurnContent's collaborators, answered with their EMPTY result so
    // the turn under test is exactly the input_requests loop.
    () => null,             // workBlock
    () => [],              // answerRegionParts
    () => null,             // answerRoutingLine
    () => null,             // answerProvenanceRow
    () => [],              // suggestedItemLabels
    () => false,            // isTerminal
    () => '00:00',          // clockTime
    () => makeEl('div'),    // widgetTurn (unused by the settled branches)
    () => makeEl('div'),    // followUpRow (unused by the settled branches)
    () => false,            // isWaitingTask (awaiting_input fixtures are never waiting)
    () => null,             // waitingActions (unreachable while isWaitingTask is false)
    () => {},               // wireAnswerAnnotations (no answer parts in these fixtures)
    () => {},                // applyAnswerMarks (no answer parts in these fixtures)
    // The renderer marks/labels below are SLICED real code (see parts[]), so
    // each slice's own hoisted declaration shadows this parameter — the stub
    // values are alignment-only. flagIcon is the one LIVE stub: the sliced
    // messageFeedbackButton calls it at render time.
    (_taskOrConv: unknown, _size: number, _tone: string, _topOffset: number, _cls: string) => makeEl('svg'), // sourceMark
    (_size: number, _tone: string) => makeEl('svg'),  // micMark
    (_size: number, _tone: string) => makeEl('svg'),  // keyboardIcon
    (_size: number, _tone: string, _topOffset: number, _cls: string) => makeEl('svg'),  // skillMark
    (_tag: string, _attrs: Record<string, unknown> | null, ..._children: unknown[]) => makeEl('svg'),  // svgEl
    (_t: { request_text?: string; transcript?: string; system_turn?: boolean }) => ( (_t && _t.system_turn) ? 'Automatic follow-up' : String(_t?.request_text ?? _t?.transcript ?? '') ), // turnRequestLabel
    (_task: { request_text?: string; transcript?: string }) => String(_task?.request_text ?? _task?.transcript ?? ''), // turnText
    (_task: unknown, _conv: unknown, _variant: string) => makeEl('button'), // messageFeedbackButton
    (_size: number, _tone: string) => makeEl('svg'),  // flagIcon — LIVE stub: the sliced messageFeedbackButton calls this
    () => {},               // wireFeedbackGestures (long-press wiring — no-op)
    () => null,             // turnTiming (fixtures have no parsable stamps)
    () => null,             // turnTimingLineNode -> no timing line
  ) as {
    renderWidgetCard: (taskId: string, req: unknown) => MockEl;
    renderTurnContent: (task: unknown, conv: unknown, newestAnswered: unknown, opts: unknown) => MockEl[];
  };

  return {
    renderSecretCard: (taskId, req) => app.renderWidgetCard(taskId, req),
    renderTurn: (task, conv) => app.renderTurnContent(task, conv, null, { hideQuestion: true }),
    apiCalls,
    openCalls,
    assignCalls,
    refreshCount: () => refreshes,
    setApiImpl: (impl) => { apiImpl = impl; },
    setPopupBlocked: (blocked) => { popupBlocked = blocked; },
  };
}

const STALE_URL = 'https://accounts.google.test/o/oauth2/auth?stale=1';
const FRESH_URL = 'https://accounts.google.test/o/oauth2/auth?fresh=2';
const REQ_ID = 'ir-9f2b7c1d4a8e';

function secretReq(overrides: Record<string, unknown> = {}) {
  return {
    request_id: REQ_ID,
    kind: 'secret',
    status: 'pending',
    prompt: 'Sign in to Google',
    params: { provider: 'google', auth_url: STALE_URL },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// The pending card
// ---------------------------------------------------------------------------

describe('sign-in card: the link is resolved at TAP time, not at render time', () => {
  it('renders a clickable control, never a raw href carrying the captured url', () => {
    const app = loadSigninApp();
    const card = app.renderSecretCard('vi-card01', secretReq());
    assert.equal(anchorsIn(card).length, 0, 'a sign-in card must not render an <a href> — the url dies within a minute');
    assert.equal(
      surfaceText(card).some((v) => v.includes(STALE_URL)),
      false,
      'the render-time url must not reach the DOM at all'
    );
    const control = buttonsIn(card).find((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with'));
    assert.ok(control, 'a pending sign-in card must render a "Continue with <provider>" control');
    assert.equal(control!.disabled, false);
    assert.ok(textOf(card).includes('Continue with Google'), 'the control names the provider');
  });

  it('tapping it POSTs to the refresh-link route for THIS request', async () => {
    const app = loadSigninApp();
    const card = app.renderSecretCard('vi-card01', secretReq());
    const control = buttonsIn(card).find((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with'))!;
    await control.click();
    assert.deepEqual(app.apiCalls, [
      { path: '/auth-requests/' + REQ_ID + '/refresh-link', method: 'POST' },
    ]);
  });

  it('opens the url the SERVER returned, not the one captured when the card rendered', async () => {
    // The core regression. The card was rendered with STALE_URL; the endpoint
    // answers FRESH_URL; the operator must land on FRESH_URL.
    const app = loadSigninApp();
    app.setApiImpl(async () => ({ ok: true, status: 'refreshed', url: FRESH_URL, rotated_at: '2026-09-29T00:00:00.000Z' }));
    const card = app.renderSecretCard('vi-card01', secretReq());
    const control = buttonsIn(card).find((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with'))!;
    await control.click();
    assert.equal(app.openCalls.length, 1, 'exactly one tab is opened');
    assert.equal(app.openCalls[0]!.url, FRESH_URL, 'the RETURNED url must be the one opened');
    assert.equal(app.openCalls[0]!.target, '_blank');
    assert.equal(app.openCalls[0]!.features, 'noopener');
    assert.equal(app.openCalls.some((c) => c.url === STALE_URL), false, 'the render-time url must never be opened');
    assert.deepEqual(app.assignCalls, [], 'no fallback navigation when the popup was allowed');
    assert.equal(control.disabled, false, 'the control is re-enabled after a successful refresh');
  });

  it('a blocked popup falls back to navigating this tab — never a stranded card', async () => {
    const app = loadSigninApp();
    app.setPopupBlocked(true);
    app.setApiImpl(async () => ({ ok: true, status: 'refreshed', url: FRESH_URL }));
    const card = app.renderSecretCard('vi-card01', secretReq());
    const control = buttonsIn(card).find((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with'))!;
    await control.click();
    assert.deepEqual(app.assignCalls, [FRESH_URL], 'a blocked popup must navigate the current tab to the returned url');
  });

  it('"starting" shows a quiet line and never retries in a loop', async () => {
    const app = loadSigninApp();
    app.setApiImpl(async () => ({ ok: true, status: 'starting' }));
    const card = app.renderSecretCard('vi-card01', secretReq());
    const control = buttonsIn(card).find((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with'))!;
    await control.click();
    assert.equal(app.apiCalls.length, 1, 'the client must ask ONCE — the 4 s poll brings the new card');
    assert.equal(app.openCalls.length, 0);
    assert.deepEqual(app.assignCalls, []);
    assert.ok(
      textOf(card).includes('Starting a fresh sign-in'),
      'a starting sign-in must say so in plain words: ' + JSON.stringify(textOf(card))
    );
    assert.equal(textOf(card).includes('Getting a fresh link'), false, 'the pending status line must be replaced, not stacked');
  });

  it('a card minted BEFORE the signin marker still renders a control, and it works', async () => {
    const app = loadSigninApp();
    app.setApiImpl(async () => ({ ok: true, status: 'refreshed', url: FRESH_URL }));
    // No `signin` marker — exactly the cards the incident was about. The
    // `auth_url` fallback is what keeps them working.
    const card = app.renderSecretCard('vi-card01', secretReq());
    const control = buttonsIn(card).find((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with'));
    assert.ok(control, 'a legacy card carrying an auth_url must NEVER render with no action — that is what stranded the operator');
    await control!.click();
    assert.deepEqual(app.apiCalls, [{ path: '/auth-requests/' + REQ_ID + '/refresh-link', method: 'POST' }]);
    assert.equal(app.openCalls[0]!.url, FRESH_URL);
  });

  it('a card the pa side marked `signin` renders the control even with no auth_url yet', () => {
    // The restart path: the driver mints the card, and its own mint stamps
    // `signin` before the login child has printed anything to rotate in.
    const app = loadSigninApp();
    const card = app.renderSecretCard('vi-card01', secretReq({ params: { provider: 'google', signin: true } }));
    assert.ok(
      buttonsIn(card).some((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with')),
      'the marker alone is enough — a link control must never depend on the URL already being there'
    );
  });

  it('a secret question that is NOT a sign-in (a key to paste) gets no link control', () => {
    // zclaude's S4 token-env card: kind `secret`, no provider, no link, and a
    // prompt that says "mint a new API key". A "Continue with Zclaude" button
    // on it can only ever answer 503 (2026-09-29).
    const app = loadSigninApp();
    const card = app.renderSecretCard(
      'vi-card01',
      secretReq({ prompt: 'Mint a new API key at the z.ai console.', params: {} })
    );
    assert.equal(
      buttonsIn(card).filter((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with')).length,
      0,
      'no sign-in control on a card that is not a sign-in'
    );
    assert.equal(anchorsIn(card).length, 0, 'and no raw link either');
    assert.ok(
      buttonsIn(card).some((b) => String(b.attrs['aria-label'] || '') === 'Send answer'),
      'the answer control is untouched — the card is still a working question'
    );
  });

  it('the agy sign-in button reads "Google", never the name of a CLI', () => {
    const app = loadSigninApp();
    const card = app.renderSecretCard(
      'vi-card01',
      secretReq({ params: { provider: 'agy', auth_url: STALE_URL, signin: true } })
    );
    const control = buttonsIn(card).find((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with'))!;
    assert.ok(control, 'the card is a sign-in, so the control renders');
    assert.match(String(control.attrs['aria-label']), /^Continue with Google$/);
    const rendered = textOf(card);
    assert.equal(rendered.includes('Agy'), false, 'no internal CLI name on the operator\'s card: ' + rendered);
    assert.equal(rendered.includes('Continue with Google'), true);
  });

  it('a failed refresh restores the control and explains in plain words', async () => {
    const app = loadSigninApp();
    app.setApiImpl(async () => {
      const err: Error & { status?: number } = new Error('Something went wrong on the server.');
      err.status = 503;
      throw err;
    });
    const card = app.renderSecretCard('vi-card01', secretReq());
    const control = buttonsIn(card).find((b) => String(b.attrs['aria-label'] || '').startsWith('Continue with'))!;
    await control.click();
    assert.equal(control.disabled, false, 'a failed refresh must leave the control tappable');
    assert.equal(app.openCalls.length, 0, 'nothing opens when the endpoint failed');
    const errLine = card.querySelector('.widget-error-line');
    assert.ok(errLine, 'the failure must surface on the card through widgetError');
    const msg = textOf(errLine);
    assert.ok(msg.length > 0);
    for (const banned of ['503', 'http', 'json', 'Error', 'Telegram', REQ_ID]) {
      assert.equal(msg.includes(banned), false, `operator-facing text must not contain ${JSON.stringify(banned)}: ${msg}`);
    }
  });
});

// ---------------------------------------------------------------------------
// The settled (expired / cancelled) card
// ---------------------------------------------------------------------------

describe('sign-in card: an expired or cancelled card keeps a forward action', () => {
  function turnWith(req: Record<string, unknown>) {
    const app = loadSigninApp();
    const nodes = app.renderTurn(
      { task_id: 'vi-card02', state: 'awaiting_input', input_requests: [req] },
      { conversation_id: 'vi-card02', state: 'awaiting_input' }
    );
    return { app, nodes };
  }

  it('an expired sign-in card renders a "Get a new link" control, not a dead end', () => {
    // `signin: true` is what the server sends on a RESOLVED row: a non-pending
    // row deliberately carries no `params` (the answer-privacy rule), so the
    // marker is derived server-side from `params.signin` OR an https auth_url.
    const { nodes } = turnWith({ request_id: REQ_ID, kind: 'secret', status: 'expired', signin: true });
    const text = textOf(nodes);
    assert.ok(text.includes('This question expired.'), 'the faded explanation stays — the operator still learns why');
    const control = buttonsIn(nodes).find((b) => textOf(b).includes('Get a new link'));
    assert.ok(control, 'an expired sign-in card must offer a way forward');
  });

  it('the expired control resolves a link through the SAME route', async () => {
    const app0 = loadSigninApp();
    app0.setApiImpl(async () => ({ ok: true, status: 'refreshed', url: FRESH_URL }));
    const nodes = app0.renderTurn(
      { task_id: 'vi-card02', state: 'awaiting_input', input_requests: [{ request_id: REQ_ID, kind: 'secret', status: 'expired', signin: true }] },
      { conversation_id: 'vi-card02', state: 'awaiting_input' }
    );
    const control = buttonsIn(nodes).find((b) => textOf(b).includes('Get a new link'))!;
    await control.click();
    assert.deepEqual(app0.apiCalls, [{ path: '/auth-requests/' + REQ_ID + '/refresh-link', method: 'POST' }]);
    assert.equal(app0.openCalls[0]!.url, FRESH_URL);
  });

  it('a cancelled sign-in card gets the control too, with its own wording', () => {
    const { nodes } = turnWith({ request_id: REQ_ID, kind: 'secret', status: 'cancelled', signin: true });
    const text = textOf(nodes);
    assert.ok(text.includes('This question was cancelled.'));
    assert.ok(buttonsIn(nodes).some((b) => textOf(b).includes('Get a new link')));
  });

  it('an expired NON-sign-in question keeps the plain line — "get a new link" there would be a lie', () => {
    const { nodes } = turnWith({ request_id: REQ_ID, kind: 'text', status: 'expired' });
    assert.ok(textOf(nodes).includes('This question expired.'));
    assert.equal(buttonsIn(nodes).filter((b) => textOf(b).includes('Get a new link')).length, 0);
  });

  it('an expired SECRET question that is not a sign-in keeps the plain line too', async () => {
    // The 2026-09-29 finding: `kind === 'secret'` was the gate, and a
    // token-env card (zclaude: "mint a new API key") is a secret card with no
    // provider link — so it offered a button that can only 503. Without the
    // server's `signin` marker it is not a sign-in.
    const app0 = loadSigninApp();
    const nodes = app0.renderTurn(
      {
        task_id: 'vi-card02',
        state: 'awaiting_input',
        input_requests: [{ request_id: REQ_ID, kind: 'secret', status: 'expired' }],
      },
      { conversation_id: 'vi-card02', state: 'awaiting_input' }
    );
    assert.ok(textOf(nodes).includes('This question expired.'));
    assert.equal(
      buttonsIn(nodes).filter((b) => textOf(b).includes('Get a new link')).length,
      0,
      'no link control on a settled card the server did not mark as a sign-in'
    );
    assert.deepEqual(app0.apiCalls, [], 'and nothing was asked of the server');
  });
});

// ---------------------------------------------------------------------------
// The route: tenant scoping + method, through the REAL router
// ---------------------------------------------------------------------------

interface RouteFixture {
  home: string;
  handle: ReturnType<typeof createRouter>;
  db: ReturnType<typeof openLedger>;
  bearer: string;
  otherBearer: string;
  mineTenantId: string;
  theirsTenantId: string;
  cleanup: () => void;
}

function writeBrokerRow(
  home: string,
  requestId: string,
  tenantId: string,
  overrides: { taskId?: string; provider?: string | null; expiresInMs?: number } = {}
): void {
  const dir = join(home, 'auth', 'requests');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${requestId}.json`),
    JSON.stringify({
      request_id: requestId,
      task_id: overrides.taskId ?? 'vi-card03',
      tenant_id: tenantId,
      shape: 'S3',
      provider: overrides.provider === undefined ? 'google' : overrides.provider,
      kind: 'secret',
      status: 'pending',
      created_at: '2026-09-29T00:00:00.000Z',
      expires_at: new Date(Date.now() + (overrides.expiresInMs ?? 900_000)).toISOString(),
      state: null,
      code_verifier: 'v',
      redirect_uri: 'http://127.0.0.1:8787/api/v1/auth/callback',
      auth_id: null,
      answer_pointer: null,
      delivered_at: null,
    }),
    'utf8'
  );
}

function makeRouteFixture(): RouteFixture {
  const home = mkdtempSync(join(tmpdir(), 'voice-inbox-signin-route-'));
  const prevHome = process.env.PA_HOME;
  process.env.PA_HOME = home; // paHome() — where the broker rows live
  const db = openLedger(join(home, 'voice-inbox', 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(home, 'pairing-codes.json'),
    routeQueuePath: join(home, 'route-queue.jsonl'),
    topicNamesPath: join(home, 'telegram-topic-names.json'),
    answersDir: join(home, 'answers'),
    filesDir: join(home, 'files'),
    pushStorageDir: join(home, 'push-storage'),
  };
  const mine = upsertTenant(db, { telegramUserId: 1001, telegramChatId: -1001234567890, displayName: 'A' });
  const theirs = upsertTenant(db, { telegramUserId: 2002, telegramChatId: -1001234567890, displayName: 'B' });
  const { token: mineToken } = createSession(db, mine.tenant_id, 168);
  const { token: theirsToken } = createSession(db, theirs.tenant_id, 168);
  return {
    home,
    db,
    handle: createRouter(deps),
    bearer: `Bearer ${mineToken}`,
    otherBearer: `Bearer ${theirsToken}`,
    mineTenantId: mine.tenant_id,
    theirsTenantId: theirs.tenant_id,
    cleanup: () => {
      try { db.close(); } catch { /* already closed */ }
      __setPaLinkLivenessForTests(undefined);
      if (prevHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function post(path: string, auth?: string): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth) headers['authorization'] = auth;
  return {
    method: 'POST',
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body: Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

describe('POST /api/v1/auth-requests/:id/refresh-link — tenant scoping', () => {
  it('an id belonging to ANOTHER tenant answers the same 404 an unknown id answers', async () => {
    const fx = makeRouteFixture();
    try {
      // Theirs row, my bearer.
      writeBrokerRow(fx.home, 'ir-theirs000001', fx.theirsTenantId!);
      const cross = await fx.handle(post('/api/v1/auth-requests/ir-theirs000001/refresh-link', fx.bearer));
      const unknown = await fx.handle(post('/api/v1/auth-requests/ir-nosuchrow01/refresh-link', fx.bearer));
      assert.equal(cross.status, 404);
      assert.equal(unknown.status, 404);
      assert.deepEqual(cross.body, unknown.body, 'cross-tenant existence must be indistinguishable from unknown');
    } finally {
      fx.cleanup();
    }
  });

  it('the 404 came from the ROUTE\'s own gate — pa is never reached for another tenant', async () => {
    // The case above cannot tell the route's gate from pa's own tenant check
    // (both answer the same `unknown-request` ⇒ 404) or from no gate at all.
    // Here the pa side is stubbed to an answer the route would have to turn
    // into a 200, and a counter proves it was never called — so deleting the
    // route's clause turns this red twice over.
    const fx = makeRouteFixture();
    let paCalls = 0;
    try {
      writeBrokerRow(fx.home, 'ir-theirs000001', fx.theirsTenantId!);
      const res = await withPaExport(
        PA_LINK_REFRESH,
        'refreshAuthLink',
        async () => {
          paCalls++;
          return { ok: true, status: 'refreshed', url: 'https://stub.invalid/x', rotatedAt: '2026-09-29T00:00:00.000Z' };
        },
        () => fx.handle(post('/api/v1/auth-requests/ir-theirs000001/refresh-link', fx.bearer))
      );
      assert.equal(res.status, 404, "another tenant's card is 404, whatever pa would have said");
      assert.equal(paCalls, 0, "the route answered before pa was ever called");
    } finally {
      fx.cleanup();
    }
  });

  it('unauthenticated is 401 — the route sits below the session gate', async () => {
    const fx = makeRouteFixture();
    try {
      const res = await fx.handle(post('/api/v1/auth-requests/ir-anything001/refresh-link'));
      assert.equal(res.status, 401);
    } finally {
      fx.cleanup();
    }
  });

  it('any method but POST is 405', async () => {
    const fx = makeRouteFixture();
    try {
      writeBrokerRow(fx.home, 'ir-mine00000001', fx.mineTenantId!);
      const req = post('/api/v1/auth-requests/ir-mine00000001/refresh-link', fx.bearer);
      const res = await fx.handle({ ...req, method: 'GET' });
      assert.equal(res.status, 405);
    } finally {
      fx.cleanup();
    }
  });
});

/* ---------------------------------------------------------------------------
 * The route's SUCCESS path — the request only the route can satisfy.
 *
 * Everything above is answered before the pa leg runs, so all of it stays
 * green with the route deleted (see the header). These drive the real router
 * against a real ledger row, a real broker row and a real run-state file, and
 * assert the 200 body the phone actually reads.
 * --------------------------------------------------------------------------- */

/** A real card: ledger task + input_request through the real writers (the
 *  same path pa's `mintRequest` takes), the broker row beside it, and a run
 *  record whose pid is THIS process. Since pa's AI-380 pid-identity check
 *  (2026-09-30) a live record must also carry a `pa auth relogin` cmdline in
 *  the process snapshot — the test runner's own cmdline fails it — so a live
 *  seed ALSO injects a self-relive snapshot through the route's
 *  `__setPaLinkLivenessForTests` seam (the same `selfReliveSnap` shape pa's
 *  auth-link-refresh suite uses); without it this tap falls through to the
 *  dead-run arm and drives the REAL `maybeAutoRelogin` (a real detached
 *  spawn from a test run). `live: false` writes a dead pid instead and
 *  clears the seam, so the dead-run tests exercise the real liveness path. */
function seedLiveCard(
  fx: RouteFixture,
  opts: { provider?: string; live?: boolean }
): { requestId: string; url: string } {
  const provider = opts.provider ?? 'agy';
  __setPaLinkLivenessForTests(
    opts.live === false
      ? undefined
      : {
          snapshotFn: async () =>
            new Map([[process.pid, { parentPid: 0, cmdline: 'node pa.js auth relogin --provider agy' }]]),
        }
  );
  const task = createTask(fx.db, fx.mineTenantId!, {
    source: 'text',
    requestText: 'Sign in to continue.',
  });
  transitionTask(fx.db, fx.mineTenantId!, task.task_id, 'routed', {
    eventKind: 'task.routed',
    routedTo: '-1001234567890_1040',
  });
  transitionTask(fx.db, fx.mineTenantId!, task.task_id, 'running', {
    eventKind: 'task.progress',
    eventPayload: { step: 'auth' },
  });
  const created = createInputRequest(fx.db, fx.mineTenantId!, task.task_id, {
    kind: 'secret',
    prompt: 'Sign in to continue.',
    params: {},
  });
  const requestId = created.request.request_id;
  const url = `https://accounts.google.com/o/oauth2/auth?state=LIVE-${requestId}`;
  writeBrokerRow(fx.home, requestId, fx.mineTenantId!, {
    taskId: task.task_id,
    provider,
    expiresInMs: 60_000,
  });
  mkdirSync(join(fx.home, 'auth'), { recursive: true });
  writeFileSync(
    join(fx.home, 'auth', 'relogin-runs.json'),
    JSON.stringify(
      {
        active: {
          [provider]: {
            provider,
            pid: opts.live === false ? 0x7ffffffe : process.pid,
            source: 'manual',
            started_at: new Date().toISOString(),
            auth_url: url,
            link_rotated_at: '2026-09-29T00:00:00.000Z',
          },
        },
        runs: [],
      },
      null,
      2
    ),
    'utf8'
  );
  return { requestId, url };
}

describe('POST /api/v1/auth-requests/:id/refresh-link — the real link is rotated in', () => {
  it("a live run's link reaches the phone: 200 refreshed, over a real ledger", async () => {
    const fx = makeRouteFixture();
    try {
      const { requestId, url } = seedLiveCard(fx, {});
      const res = await fx.handle(post(`/api/v1/auth-requests/${requestId}/refresh-link`, fx.bearer));
      assert.equal(res.status, 200, `body: ${JSON.stringify(res.body)}`);
      assert.equal((res.body as any).status, 'refreshed');
      assert.equal((res.body as any).url, url);

      // The REAL producer's effect on the REAL ledger row: the card now
      // carries the live URL (the app never renders it, but a rotated link is
      // the proof the write landed).
      const row = fx.db
        .prepare('SELECT params_json, status FROM input_requests WHERE request_id = ?')
        .get(requestId) as { params_json: string; status: string } | undefined;
      assert.ok(row, 'the card row exists');
      assert.equal(JSON.parse(row!.params_json).auth_url, url);
      assert.equal(row!.status, 'pending');
    } finally {
      fx.cleanup();
    }
  });

  it('a DEAD run starts a new sign-in instead of answering 503 (the 2026-09-29 blocker)', async () => {
    const fx = makeRouteFixture();
    const spawners: string[] = [];
    const opts: Record<string, unknown>[] = [];
    try {
      const { requestId } = seedLiveCard(fx, { live: false });
      const res = await withPaExport(
        PA_AUTO_RELOGIN,
        'maybeAutoRelogin',
        async (provider: string, deps?: Record<string, unknown>) => {
          spawners.push(provider);
          opts.push(deps ?? {});
          return { spawned: true, pid: 4242 };
        },
        () => fx.handle(post(`/api/v1/auth-requests/${requestId}/refresh-link`, fx.bearer))
      );
      // `maybeAutoRelogin` is stubbed, not the adapter: the point is that the
      // route SUPPLIES a spawner at all. Before the fix it supplied none, so
      // `starting` was unreachable and this was a 503 — the exact incident
      // (a dead run's card with nothing the operator could do).
      assert.equal(res.status, 200, `body: ${JSON.stringify(res.body)}`);
      assert.equal((res.body as any).status, 'starting');
      assert.deepEqual(spawners, ['agy'], "the spawner is asked for the card's own provider");
      // The tap is ATTENDED (2026-10-05 wave): without `attended: true` the
      // spawner's own quiet-window / spacing / unanswered-24h gates answer a
      // deliberate tap with the same 503 this route turns into plain words —
      // which is how a card tap "did nothing" during an active auto-backoff.
      assert.equal(opts.length, 1);
      assert.equal(opts[0].attended, true, 'a card tap must reach the spawner as attended');
      assert.equal(opts[0].exceptRequestId, requestId, 'the tapped card is the one exempt row');
    } finally {
      fx.cleanup();
    }
  });

  it('a spawner that refuses is the plain 503 the operator already knows', async () => {
    const fx = makeRouteFixture();
    try {
      const { requestId } = seedLiveCard(fx, { live: false });
      const res = await withPaExport(
        PA_AUTO_RELOGIN,
        'maybeAutoRelogin',
        async () => ({ spawned: false, reason: 'quiet-window' }),
        () => fx.handle(post(`/api/v1/auth-requests/${requestId}/refresh-link`, fx.bearer))
      );
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { ok: false, error: 'sign-in is not running — try again in a moment' });
    } finally {
      fx.cleanup();
    }
  });

  it('an already-answered card is a quiet 200, never a resurrection', async () => {
    const fx = makeRouteFixture();
    try {
      const { requestId } = seedLiveCard(fx, {});
      fx.db.prepare("UPDATE input_requests SET status = 'answered' WHERE request_id = ?").run(requestId);
      const res = await fx.handle(post(`/api/v1/auth-requests/${requestId}/refresh-link`, fx.bearer));
      assert.equal(res.status, 200, `body: ${JSON.stringify(res.body)}`);
      assert.equal((res.body as any).status, 'answered');
    } finally {
      fx.cleanup();
    }
  });
});
