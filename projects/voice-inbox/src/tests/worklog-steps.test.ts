/**
 * Work-log step details (WP-5, 2026-09-22; WP-8b card styling): asks fold
 * INTO the step stream as indented card children — an input_needed event
 * renders a compact ask card (kind chip + clamped prompt + expand affordance
 * + option chips for choice asks), an input_received event renders an answer
 * card ('You answered' chip + quote for displayable kinds, 'You answered
 * (kept private)' for masked ones — never the literal 'answered — answered').
 * snap-carrying events get a .work-snap thumbnail, and task.progress events
 * carrying payload.live_input render their summary line but are excluded from
 * the "N updates" count. Two surfaces pinned:
 *  (a) source invariants on public/app.js (the live_input exclusion regex and
 *      the card builders — a silent revert to the 'asked —' form can't pass),
 *      and
 *  (b) a vm-level render of workBlock against the same minimal-DOM harness
 *      pattern as screencast-live-pane.test.ts.
 * Plus the WP-6 client half: conversationHeaderWord takes its running phase
 * from the newest RUNNING member task, never the newest member outright.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

// --- source invariants ---------------------------------------------------------

describe('work-log fold-in (source invariants)', () => {
  it('live_input progress events are excluded from the updates count', () => {
    assert.match(
      APP_SRC,
      /task\.progress'?\s*\n?\s*&&\s*!\(e\.payload[\s\S]*live_input/,
      'workBlock must filter payload.live_input out of the "N updates" progress count'
    );
  });

  it('the fold-in rows render card structure, never the raw asked/answered dump (WP-8b)', () => {
    assert.equal(APP_SRC.includes("'asked — '"), false, 'raw asked — string must be gone');
    assert.equal(APP_SRC.includes("'answered — '"), false, 'raw answered — string must be gone');
    assert.ok(APP_SRC.includes("class: 'work-sub ask-card'"), 'ask card class missing');
    assert.ok(APP_SRC.includes("class: 'work-sub answer-card'"), 'answer card class missing');
    assert.ok(APP_SRC.includes("class: 'ask-chip'"), 'question chip missing');
    assert.ok(APP_SRC.includes('asks you to choose'), 'choice kind label missing');
    assert.ok(APP_SRC.includes('needs a private answer'), 'secret kind label missing');
    assert.ok(APP_SRC.includes('You answered (kept private)'), 'masked-answer label missing');
    assert.ok(APP_SRC.includes('askCard(req)'), 'input_needed must render the ask card');
    assert.ok(APP_SRC.includes('answerCard(req)'), 'input_received must render the answer card');
    assert.match(APP_SRC, /params\.options/, 'choice option chips must read params.options');
    assert.ok(APP_SRC.includes("class: 'work-sub'"), 'work-sub child row missing');
    assert.ok(APP_SRC.includes("class: 'work-snap'"), 'work-snap thumbnail missing');
    assert.match(APP_SRC, /attachSnap\(img, task\.task_id, ev\.event_id\)/, 'snap attach call missing');
  });

  it('attachSnap rides the raw-fetch shape: bearer header, 401→login, !ok→drop', () => {
    // The shipped design splits the idiom: loadSnap is the async raw fetch
    // (bearer, 401→login, null on failure), fillSnapImg drops the img, and
    // attachSnap is the sync lazy-visibility wiring (IntersectionObserver).
    const wiring = /function attachSnap[\s\S]*?\n}/.exec(APP_SRC)?.[0];
    assert.ok(wiring !== undefined, 'attachSnap not found in app.js');
    assert.ok(wiring.includes('fillSnapImg(img, taskId, eventId)'), 'attachSnap must drive the fill');
    const loader = /function loadSnap[\s\S]*?\n}/.exec(APP_SRC)?.[0];
    assert.ok(loader !== undefined, 'loadSnap not found in app.js');
    assert.ok(loader.includes("'/snaps/'"), 'the snap loader must hit the snaps route');
    assert.ok(loader.includes('Bearer '), 'the snap loader must send the bearer header');
    assert.ok(loader.includes('res.status === 401'), '401 → session-expired login path missing');
    const fill = /async function fillSnapImg[\s\S]*?\n}/.exec(APP_SRC)?.[0];
    assert.ok(fill !== undefined && fill.includes('img.remove()'), 'a failed fetch must drop the img (no broken glyph)');
  });

  it('WP-6: conversationHeaderWord takes the running phase from a RUNNING member', () => {
    const fn = /function conversationHeaderWord[\s\S]*?\n}/.exec(APP_SRC)?.[0];
    assert.ok(fn !== undefined, 'conversationHeaderWord not found in app.js');
    assert.ok(
      fn.includes(".state === 'running'"),
      'the phase pick must select a running member, not the newest member outright'
    );
  });
});

// --- vm-level render ----------------------------------------------------------
//
// Minimal DOM mock: h() needs createElement/createTextNode plus the property
// surface workBlock touches (className, setAttribute, append, addEventListener,
// dataset, style, hidden, remove for the img drop path).

interface MockEl {
  tagName: string;
  nodeType: number;
  className: string;
  attrs: Record<string, string>;
  children: unknown[];
  dataset: Record<string, string>;
  style: Record<string, string>;
  hidden: boolean;
  src: string;
  removed: boolean;
  listeners: Record<string, Array<(e?: unknown) => void>>;
  setAttribute: (k: string, v: string) => void;
  addEventListener: (t: string, fn: (e?: unknown) => void) => void;
  append: (...kids: unknown[]) => void;
  replaceChildren: (...kids: unknown[]) => void;
  remove: () => void;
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
    src: '',
    removed: false,
    listeners: {},
    setAttribute: (k, v) => {
      el.attrs[k] = String(v);
      if (k === 'hidden') el.hidden = true;
    },
    addEventListener: (t, fn) => {
      (el.listeners[t] ||= []).push(fn);
    },
    append: (...kids) => {
      el.children.push(...kids);
    },
    replaceChildren: (...kids) => {
      el.children.length = 0;
      el.children.push(...kids);
    },
    remove: () => {
      el.removed = true;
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
    hidden: false,
  };
}

/** Recursively collect rendered text (h() nests text nodes + elements). */
function textOf(node: unknown): string {
  if (node === null || node === undefined || node === false) return '';
  const n = node as { nodeType?: number; textContent?: string; children?: unknown[] };
  if (n.nodeType === 3) return n.textContent ?? '';
  if (Array.isArray(n.children)) return n.children.map(textOf).join('');
  return '';
}

/** All descendant elements whose className contains `cls`. */
function findByClass(node: unknown, cls: string): MockEl[] {
  const out: MockEl[] = [];
  const walk = (v: unknown): void => {
    const n = v as MockEl;
    if (!n || typeof n !== 'object' || !Array.isArray(n.children)) return;
    if (String(n.className || '').split(/\s+/).includes(cls)) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(node);
  return out;
}

interface AppVm {
  app: {
    workBlock: (task: Record<string, unknown>, conv?: Record<string, unknown>) => unknown;
    latestProgressStep: (task: Record<string, unknown>) => string | null;
    conversationHeaderWord: (conv: Record<string, unknown>) => { text: string; tone: string };
    plainWorkText: (text: unknown) => unknown;
    state: { expanded: Set<string>; expandedSteps: Set<string> };
  };
  fetchCalls: string[];
}

function loadApp(): AppVm {
  // Strip the boot() call — same loader as screencast-live-pane.test.ts.
  const stripped = APP_SRC.replace(/\nboot\(\);\s*$/, '\n');
  assert.notEqual(stripped.length, APP_SRC.length, 'the trailing boot() call was not found to strip');
  const fetchCalls: string[] = [];
  const fetchMock = (url: string, _opts: unknown) => {
    fetchCalls.push(String(url));
    return Promise.resolve({
      status: 200,
      ok: true,
      blob: () => Promise.resolve({}),
    });
  };
  const factory = new Function(
    'document',
    'window',
    'localStorage',
    'navigator',
    'history',
    'location',
    'fetch',
    'getComputedStyle',
    'WebSocket',
    'Image',
    'Notification',
    'URL',
    'requestAnimationFrame',
    stripped +
      '\n; return { workBlock, latestProgressStep, conversationHeaderWord, plainWorkText, state };'
  );
  const storage = new Map<string, string>([['vi.session_token', 'sess-tok']]);
  // A URL subclass shadows the global inside the factory scope — subclassing
  // (not Object.assign on the real URL) so the createObjectURL stub can't
  // leak into this process's other tests.
  class UrlShim extends URL {
    static createObjectURL(_blob: unknown): string {
      return 'blob:mock';
    }
  }
  const app = factory(
    makeDoc(),
    { addEventListener: () => {}, removeEventListener: () => {} },
    {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, String(v)),
      removeItem: (k: string) => void storage.delete(k),
    },
    {},
    {},
    {},
    fetchMock,
    () => ({ getPropertyValue: () => '' }),
    class {},
    class {},
    class {}, // WS, Image, Notification — the retired EventSource arg went too (ws-push cutover)
    UrlShim,
    (_fn: () => void) => 0
  );
  return { app, fetchCalls };
}

describe('workBlock fold-in (vm)', () => {
  it('ask/answer cards fold under their events, a snap renders, live_input stays out of the count', async () => {
    const { app, fetchCalls } = loadApp();
    const task = {
      task_id: 'vi-fold01',
      state: 'running',
      created_at: '2026-09-22T10:00:00.000Z',
      updated_at: '2026-09-22T10:05:00.000Z',
      events: [
        { kind: 'task.progress', ts: '2026-09-22T10:01:00.000Z', payload: { step: 'building' } },
        {
          kind: 'task.input_needed',
          ts: '2026-09-22T10:02:00.000Z',
          payload: { request_id: 'ir-1', kind: 'choice' },
          event_id: 41,
        },
        {
          kind: 'task.input_received',
          ts: '2026-09-22T10:03:00.000Z',
          payload: { request_id: 'ir-1', kind: 'choice' },
          event_id: 42,
        },
        {
          kind: 'task.input_needed',
          ts: '2026-09-22T10:03:30.000Z',
          payload: { request_id: 'ir-2', kind: 'secret' },
          event_id: 43,
        },
        {
          kind: 'task.input_received',
          ts: '2026-09-22T10:03:45.000Z',
          payload: { request_id: 'ir-2', kind: 'secret' },
          event_id: 44,
        },
        {
          kind: 'task.progress',
          ts: '2026-09-22T10:04:00.000Z',
          payload: { live_input: { type: 'tap', chars: 0 } },
          summary: 'Operator live input: tap (0 chars)',
        },
      ],
      input_requests: [
        {
          request_id: 'ir-1',
          kind: 'choice',
          status: 'answered',
          prompt: 'Which colour should the report use?',
          params: { options: [{ label: 'Blue' }, { label: 'Green' }] },
          answer_text: 'pick blue',
          created_at: '2026-09-22T10:02:00.000Z',
        },
        {
          request_id: 'ir-2',
          kind: 'secret',
          status: 'answered',
          prompt: 'API key?',
          answer_text: 'answered',
          created_at: '2026-09-22T10:03:30.000Z',
        },
      ],
      snap_event_ids: [42],
    };
    // The task is the conversation's newest turn, so its snaps auto-load
    // (recentSnapTaskIds over conv; without a conv the row degrades to the
    // "Show screenshot" on-demand control by design).
    const block = app.workBlock(task as never, { tasks: [task] } as never) as MockEl;
    assert.ok(block, 'workBlock returned null');

    // WP-8b: the ask card carries the kind chip + the prompt + option chips;
    // the choice answer renders 'You answered' + its text, and the masked
    // secret answer reads 'You answered (kept private)' — never its text.
    const askCards = findByClass(block, 'ask-card');
    assert.equal(askCards.length, 2, 'one ask card per input_needed event');
    const firstAsk = textOf(askCards[0]);
    assert.ok(firstAsk.includes('asks you to choose'), `kind label missing: ${firstAsk}`);
    assert.ok(firstAsk.includes('Which colour should the report use?'), `prompt missing: ${firstAsk}`);
    const optionChips = findByClass(askCards[0], 'ask-option').map(textOf);
    assert.deepEqual(optionChips, ['Blue', 'Green'], 'choice params must render option chips');

    const answerCards = findByClass(block, 'answer-card');
    assert.equal(answerCards.length, 2, 'one answer card per input_received event');
    const firstAnswer = textOf(answerCards[0]);
    assert.ok(firstAnswer.includes('You answered'), `answer chip missing: ${firstAnswer}`);
    assert.ok(firstAnswer.includes('pick blue'), `displayable answer text missing: ${firstAnswer}`);
    const secretAnswer = textOf(answerCards[1]);
    assert.ok(
      secretAnswer.includes('You answered (kept private)'),
      `masked kinds must render the private label: ${secretAnswer}`
    );
    assert.equal(
      secretAnswer.includes('answered — answered'), false,
      'never the literal masked dump'
    );

    const snaps = findByClass(block, 'work-snap');
    assert.equal(snaps.length, 1, 'exactly one snap thumbnail for snap_event_ids [42]');
    assert.equal(snaps[0].tagName, 'IMG');
    // attachSnap fires its bearer fetch for the snaps route.
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      fetchCalls.some((u) => u.includes(`/tasks/vi-fold01/snaps/42`)),
      `no snaps fetch fired: ${fetchCalls.join(', ')}`
    );

    // The updates count excludes the live_input event: 'building' is the only
    // counted progress event → "1 update", and the live_input line still renders.
    const allText = textOf(block);
    assert.ok(allText.includes('1 update'), `count should read "1 update": ${allText}`);
    assert.equal(allText.includes('2 updates'), false, 'live_input must not inflate the count');
    assert.ok(
      allText.includes('Operator live input: tap (0 chars)'),
      'the live_input summary still renders as a work line'
    );

    // latestProgressStep ignores the trailing live_input event (it has no step).
    assert.equal(app.latestProgressStep(task as never), 'building');
  });

  it('WP-6: the header running phase comes from the running member, not the newest', () => {
    const { app } = loadApp();
    const conv = {
      status: 'running',
      tasks: [
        {
          task_id: 't-done',
          state: 'done',
          events: [{ kind: 'task.progress', payload: { step: 'planning' } }],
        },
        {
          task_id: 't-running',
          state: 'running',
          events: [{ kind: 'task.progress', payload: { step: 'verifying' } }],
        },
        {
          task_id: 't-cancelled',
          state: 'cancelled',
          events: [{ kind: 'task.progress', payload: { step: 'cleanup' } }],
        },
      ],
    };
    const word = app.conversationHeaderWord(conv as never);
    assert.equal(
      word.text,
      'Running · Verifying',
      'the phase must come from the running member, not the newest (cancelled) member'
    );
  });
});

// ---------------------------------------------------------------------------
// Failover worker attribution (WP-5, 2026-10-30; D8 renderer / D11 closed-hop
// rule / D13 free stack sub-worker): once any event names its worker, the
// expanded work log heads each hop (cli · model · effort) instead of the one
// task-level line; a worker_switch line renders under the OLD heading and the
// new hop opens right after it; free stack run lines nest under their own
// `.work-sub` subheading and never open, close or credit a hop. Legacy tasks
// render byte-identically (H1 golden captured from HEAD through this same vm
// harness before the edit; H2/H9/H12 recorded red-on-HEAD — scratch
// wp5-harness.mjs recipe, since the gate had to wait for WP-D's claim).
// Events keep their own index, so fold keys `p<idx>` never move.
// ---------------------------------------------------------------------------

/** textOf minus `.work-line-time` spans — the relative-time render moves
 *  between capture and run, so pinned texts must not carry it. */
function textOfStable(node: unknown): string {
  const n = node as { nodeType?: number; textContent?: string; children?: unknown[] } | null;
  if (!n || typeof n !== 'object') return '';
  if (n.nodeType === 3) return n.textContent ?? '';
  if (!Array.isArray(n.children)) return '';
  return n.children
    .filter((c) => !(c && typeof c === 'object'
      && String((c as MockEl).className || '').split(/\s+/).includes('work-line-time')))
    .map((c) => textOfStable(c))
    .join('');
}

interface WorkChild {
  className: string;
  text: string;
}

/** `[{className, text}]` of the direct `.work-log` children (the LEGACY_GOLDEN
 *  serialization). */
function workLogChildren(block: MockEl): WorkChild[] {
  const log = findByClass(block, 'work-log')[0];
  assert.ok(log, 'no .work-log in the rendered block');
  return log.children.filter(Boolean).map((c) => {
    const el = c as MockEl;
    return { className: String(el.className || ''), text: textOfStable(el) };
  });
}

/** The raw direct `.work-log` children (for fold-key clicks). */
function workLogElements(block: MockEl): MockEl[] {
  const log = findByClass(block, 'work-log')[0];
  assert.ok(log, 'no .work-log in the rendered block');
  return log.children.filter(Boolean) as MockEl[];
}

type ChildKind = 'hop' | 'sub' | 'subline' | 'line' | 'other';

interface ClassifiedChild {
  kind: ChildKind;
  text: string;
}

/** D13 classification of the direct children: a `hop` is a work-line
 *  work-provenance node; a `sub` a .work-sub whose first child is provenance;
 *  a `subline` a .work-sub whose first child is a plain work-line. Headings
 *  carry no time span, so their text compares exactly; lines by includes. */
function classifyWorkLog(block: MockEl): ClassifiedChild[] {
  return workLogElements(block).map((el) => {
    const cls = String(el.className || '').split(/\s+/);
    const kids = (el.children || []).filter(Boolean) as MockEl[];
    const firstCls = kids[0] ? String(kids[0].className || '').split(/\s+/) : [];
    if (cls.includes('work-sub')) {
      if (firstCls.includes('work-provenance')) return { kind: 'sub' as ChildKind, text: textOf(kids[0]) };
      if (firstCls.includes('work-line')) return { kind: 'subline' as ChildKind, text: textOfStable(kids[0]) };
      return { kind: 'other' as ChildKind, text: textOfStable(el) };
    }
    if (cls.includes('work-line') && cls.includes('work-provenance')) {
      return { kind: 'hop' as ChildKind, text: textOf(el) };
    }
    if (cls.includes('work-line')) return { kind: 'line' as ChildKind, text: textOfStable(el) };
    return { kind: 'other' as ChildKind, text: textOfStable(el) };
  });
}

function assertChildrenMatch(actual: ClassifiedChild[], expected: Array<[ChildKind, string]>): void {
  assert.equal(
    actual.length, expected.length,
    `child count ${actual.length} != ${expected.length}: ${JSON.stringify(actual.map((k) => k.kind + '|' + k.text))}`
  );
  actual.forEach((k, i) => {
    assert.equal(k.kind, expected[i][0], `child ${i} kind ${k.kind} != ${expected[i][0]}: ${k.text}`);
    if (k.kind === 'hop' || k.kind === 'sub') {
      assert.ok(k.text === expected[i][1] || k.text.startsWith(expected[i][1]),
        `child ${i} text "${k.text}" != "${expected[i][1]}"`);
    } else {
      assert.ok(k.text.includes(expected[i][1]), `child ${i} "${k.text}" lacks "${expected[i][1]}"`);
    }
  });
}

function receivedEvent(id: number, ts: string): Record<string, unknown> {
  return { event_id: id, kind: 'task.received', ts, payload: { source: 'text', chars: 42 } };
}

function routedEvent(id: number, ts: string): Record<string, unknown> {
  return { event_id: id, kind: 'task.routed', ts, payload: { routed_to: '0_lane1', reason: 'placed' } };
}

function progressEvent(id: number, ts: string, payload: Record<string, unknown>): Record<string, unknown> {
  return { event_id: id, kind: 'task.progress', ts, payload };
}

function laneStepEvent(id: number, ts: string, step: string, sub: unknown): Record<string, unknown> {
  return progressEvent(id, ts, { step, sub_worker: sub });
}

function legacyFixture(): Record<string, unknown> {
  return {
    task_id: 'vi-lega0000001',
    state: 'done',
    created_at: '2026-10-30T08:00:00.000Z',
    updated_at: '2026-10-30T08:05:00.000Z',
    worker_cli: 'zclaude',
    worker_model: 'glm-x',
    worker_effort: 'medium',
    events: [
      receivedEvent(1, '2026-10-30T08:00:10.000Z'),
      routedEvent(2, '2026-10-30T08:00:20.000Z'),
      progressEvent(3, '2026-10-30T08:00:30.000Z', { step: 'started' }),
      progressEvent(4, '2026-10-30T08:01:00.000Z', { step: 'Reading: the inbox rules' }),
    ],
  };
}

/** H1's golden, captured from HEAD app.js through this vm harness before the
 *  WP-5 edit (scratch/wp5-harness.mjs golden mode); the provenance line went
 *  plain-language in brief 02 (2026-11-03): the mapped label only. */
const LEGACY_GOLDEN: WorkChild[] = [
  { className: 'work-line work-provenance faded', text: 'Z-Claude · GLM X · medium effort' },
  { className: 'work-line', text: 'Task received' },
  { className: 'work-line', text: 'Task routed to a topicplaced' },
  { className: 'work-line', text: 'Started' },
  { className: 'work-line', text: 'Reading: the inbox rules' },
];

const INCIDENT_TASK: Record<string, unknown> = {
  task_id: 'vi-incd0000001',
  state: 'done',
  created_at: '2026-10-30T10:00:00.000Z',
  updated_at: '2026-10-30T10:06:00.000Z',
  worker_cli: 'zclaude',
  worker_model: 'glm-5.3-flash[1m]',
  worker_effort: 'medium',
  events: [
    receivedEvent(1, '2026-10-30T10:00:10.000Z'),
    routedEvent(2, '2026-10-30T10:00:20.000Z'),
    progressEvent(3, '2026-10-30T10:00:30.000Z', { step: 'started', worker: { cli: 'agy', model: 'gemini-3.8-flash', effort: 'high' } }),
    progressEvent(4, '2026-10-30T10:02:00.000Z', {
      step: 'agy stopped before finishing, continuing on zclaude',
      worker_switch: { from: 'agy', to: 'zclaude', failover: true, from_model: 'gemini-3.8-flash', from_effort: 'high' },
      worker: { cli: 'zclaude', effort: 'medium' },
    }),
    progressEvent(5, '2026-10-30T10:02:10.000Z', { step: 'started', worker: { cli: 'zclaude', effort: 'medium' } }),
    progressEvent(6, '2026-10-30T10:03:00.000Z', { step: 'Verifying: reading the alerts', worker: { cli: 'zclaude', effort: 'medium' } }),
  ],
};

const KILO_SUB = { run: 'r1', cli: 'kilo', model: 'kilo/m1:free' };

const LANE_E2E_FIXTURE: Record<string, unknown> = {
  task_id: 'vi-0e2e5ab0c0de',
  state: 'running',
  source: 'text',
  created_at: '2026-10-30T11:00:00.000Z',
  updated_at: '2026-10-30T11:30:00.000Z',
  worker_cli: 'zclaude',
  worker_model: null,
  worker_effort: 'medium',
  events: [
    progressEvent(1, '2026-10-30T11:00:30.000Z', { step: 'started', worker: { cli: 'agy', model: 'gemini-3.8-flash', effort: 'high' } }),
    progressEvent(2, '2026-10-30T11:02:00.000Z', {
      step: 'agy stopped before finishing, continuing on zclaude',
      worker_switch: { from: 'agy', to: 'zclaude', failover: true, from_model: 'gemini-3.8-flash', from_effort: 'high' },
      worker: { cli: 'zclaude', effort: 'medium' },
    }),
    progressEvent(3, '2026-10-30T11:02:10.000Z', { step: 'started', worker: { cli: 'zclaude', effort: 'medium' } }),
    laneStepEvent(4, '2026-10-30T11:05:00.000Z', 'Building: the background build lane has started working through its queue.', { run: 'logs7' }),
    laneStepEvent(5, '2026-10-30T11:10:00.000Z', 'Building: zz wpd noop is underway on the background build lane.', { run: 'logs7', cli: 'opencode', model: 'opencode/beam-free' }),
    laneStepEvent(6, '2026-10-30T11:20:00.000Z', 'Building: zz wpd noop finished on the background lane.', { run: 'logs7', cli: 'opencode', model: 'opencode/beam-free' }),
    laneStepEvent(7, '2026-10-30T11:29:00.000Z', 'All queued background work has finished.', { run: 'logs7' }),
  ],
};

describe('workBlock failover hops (vm, 2026-10-30)', () => {
  it('H1: a legacy fixture renders byte-identically to HEAD; one payload.worker changes it', () => {
    const { app } = loadApp();
    const task = legacyFixture();
    const children = workLogChildren(app.workBlock(task as never, { tasks: [task] } as never) as MockEl);
    assert.deepEqual(children, LEGACY_GOLDEN, 'the legacy fixture must render exactly as HEAD');
    // Discrimination: the same fixture with ONE attributed event must not
    // match the golden — a golden that passes for both would certify nothing.
    const attributed = legacyFixture();
    const attributedEvents = attributed.events as Array<{ payload: Record<string, unknown> }>;
    attributedEvents[3].payload.worker = { cli: 'zclaude' };
    const changed = workLogChildren(app.workBlock(attributed as never, { tasks: [attributed] } as never) as MockEl);
    assert.notDeepEqual(changed, LEGACY_GOLDEN, 'one payload.worker must change the render');
  });

  it('H2: the incident shape renders explicit identity headings and one plain Started line (2026-11-09)', () => {
    const { app } = loadApp();
    const block = app.workBlock(INCIDENT_TASK, { tasks: [INCIDENT_TASK] } as never) as MockEl;
    // 2026-11-09: helper · model · effort live in the HEADINGS — the first hop
    // included — and the Started line is plain. The second bare 'started' is
    // skipped, so exactly ONE 'Started' line renders.
    assertChildrenMatch(classifyWorkLog(block), [
      ['line', 'Task received'],
      ['line', 'Task routed'],
      ['hop', 'Antigravity · Gemini 3.8 Flash · high effort'],
      ['line', 'Started'],
      ['line', 'agy stopped before finishing, continuing on zclaude'],
      ['hop', 'Z-Claude · GLM 5.3 Flash (1M context) · medium effort'],
      ['line', 'Verifying: reading the alerts'],
    ]);
  });

  it('H3: unattributed events and steer markers stay under the open heading', () => {
    const { app } = loadApp();
    const task: Record<string, unknown> = {
      task_id: 'vi-unat0000001',
      state: 'running',
      created_at: '2026-10-30T10:00:00.000Z',
      updated_at: '2026-10-30T10:06:00.000Z',
      worker_cli: 'zclaude',
      worker_model: 'glm-5.3-flash[1m]',
      worker_effort: 'medium',
      events: [
        progressEvent(1, '2026-10-30T10:00:30.000Z', { step: 'started', worker: { cli: 'agy', model: 'gemini-3.8-flash', effort: 'high' } }),
        progressEvent(2, '2026-10-30T10:00:40.000Z', { step: 'Checking the queue' }),
        progressEvent(3, '2026-10-30T10:00:50.000Z', { step: 'Follow-up arrived — weaving it in', steer_outcome: 'interrupted' }),
        progressEvent(4, '2026-10-30T10:02:00.000Z', {
          step: 'agy stopped before finishing, continuing on zclaude',
          worker_switch: { from: 'agy', to: 'zclaude', failover: true, from_model: 'gemini-3.8-flash', from_effort: 'high' },
          worker: { cli: 'zclaude', effort: 'medium' },
        }),
        progressEvent(5, '2026-10-30T10:02:10.000Z', { step: 'started', worker: { cli: 'zclaude', effort: 'medium' } }),
        progressEvent(6, '2026-10-30T10:03:00.000Z', { step: 'Reading: the alerts', worker: { cli: 'zclaude', effort: 'medium' } }),
      ],
    };
    const block = app.workBlock(task, { tasks: [task] } as never) as MockEl;
    assertChildrenMatch(classifyWorkLog(block), [
      ['hop', 'Antigravity · Gemini 3.8 Flash · high effort'],
      ['line', 'Started'],
      ['line', 'Checking the queue'],
      ['line', 'Follow-up arrived — weaving it in'],
      ['line', 'agy stopped before finishing, continuing on zclaude'],
      ['hop', 'Z-Claude · GLM 5.3 Flash (1M context) · medium effort'],
      ['line', 'Reading: the alerts'],
    ]);
  });

  it('H4: malformed worker payloads everywhere → the legacy structure (golden equality)', () => {
    const { app } = loadApp();
    const task = legacyFixture();
    const events = task.events as Record<string, unknown>[];
    (events[0].payload as Record<string, unknown>).worker = 'agy';
    (events[1].payload as Record<string, unknown>).worker = { cli: 7 };
    (events[2].payload as Record<string, unknown>).worker = {};
    (events[2].payload as Record<string, unknown>).worker_switch = 'x';
    (events[3].payload as Record<string, unknown>).worker = { cli: '', model: 9 };
    (events[3].payload as Record<string, unknown>).sub_worker = { run: '' };
    const children = workLogChildren(app.workBlock(task as never, { tasks: [task] } as never) as MockEl);
    assert.deepEqual(children, LEGACY_GOLDEN, 'malformed attribution must render exactly as HEAD');
  });

  it('H5: the fold key p<idx> is unchanged in hop mode', () => {
    const { app } = loadApp();
    const longStep
      = 'Running: the background verification pass is working through the queued checks one by one.';
    const task: Record<string, unknown> = {
      task_id: 'vi-foldhop0001',
      state: 'running',
      created_at: '2026-10-30T10:00:00.000Z',
      updated_at: '2026-10-30T10:06:00.000Z',
      worker_cli: 'zclaude',
      worker_model: null,
      worker_effort: 'medium',
      events: [
        progressEvent(1, '2026-10-30T10:00:30.000Z', { step: 'started', worker: { cli: 'agy', model: 'gemini-x', effort: 'high' } }),
        progressEvent(2, '2026-10-30T10:02:00.000Z', {
          step: 'agy stopped before finishing, continuing on zclaude',
          worker_switch: { from: 'agy', to: 'zclaude', failover: true, from_model: 'gemini-x', from_effort: 'high' },
          worker: { cli: 'zclaude', effort: 'medium' },
        }),
        progressEvent(3, '2026-10-30T10:02:10.000Z', { step: 'started', worker: { cli: 'zclaude', effort: 'medium' } }),
        progressEvent(4, '2026-10-30T10:03:00.000Z', { step: longStep, worker: { cli: 'zclaude', effort: 'medium' } }),
      ],
    };
    assert.ok(longStep.length > 80, 'fixture step must be a long step');
    const block = app.workBlock(task, { tasks: [task] } as never) as MockEl;
    const raw = workLogElements(block);
    const longLine = raw[raw.length - 1];
    const btn = findByClass(longLine, 'work-line-meta-toggle')[0];
    assert.ok(btn, 'the long step carries its tap-to-expand toggle');
    const handlers = btn.listeners.click;
    assert.ok(handlers && handlers.length, 'no click handler on the step toggle');
    handlers[0]({});
    assert.ok(
      (app.state.expandedSteps as Set<string>).has('vi-foldhop0001:p3'),
      `the fold key must stay p<event index> (p3) in hop mode: ${[...(app.state.expandedSteps as Set<string>)].join(',')}`
    );
  });

  it('H6: a neutral switch with an unchanged combination opens no duplicate heading', () => {
    const { app } = loadApp();
    const task: Record<string, unknown> = {
      task_id: 'vi-neut0000001',
      state: 'done',
      created_at: '2026-10-30T10:00:00.000Z',
      updated_at: '2026-10-30T10:06:00.000Z',
      worker_cli: 'zclaude',
      worker_model: 'glm-5.3-flash[1m]',
      worker_effort: 'medium',
      events: [
        progressEvent(1, '2026-10-30T10:00:30.000Z', { step: 'started', worker: { cli: 'zclaude', model: 'glm-5.3-flash[1m]', effort: 'medium' } }),
        progressEvent(2, '2026-10-30T10:02:00.000Z', {
          step: 'Continuing on zclaude instead of zclaude',
          worker_switch: { from: 'zclaude', to: 'zclaude', from_model: 'glm-5.3-flash[1m]', from_effort: 'medium' },
          worker: { cli: 'zclaude', model: 'glm-5.3-flash[1m]', effort: 'medium' },
        }),
        progressEvent(3, '2026-10-30T10:03:00.000Z', { step: 'Reading: the alerts', worker: { cli: 'zclaude', model: 'glm-5.3-flash[1m]', effort: 'medium' } }),
      ],
    };
    const block = app.workBlock(task, { tasks: [task] } as never) as MockEl;
    const kids = classifyWorkLog(block);
    const hops = kids.filter((k) => k.kind === 'hop');
    // 2026-11-09: one worker opens exactly ONE heading (the identity of that
    // worker) — a neutral switch to the same combination adds none.
    assert.equal(hops.length, 1, `exactly one heading for a single worker, got: ${JSON.stringify(hops)}`);
    assertChildrenMatch(kids, [
      ['hop', 'Z-Claude · GLM 5.3 Flash (1M context) · medium effort'],
      ['line', 'Started'],
      ['line', 'Continuing on zclaude instead of zclaude'],
      ['line', 'Reading: the alerts'],
    ]);
  });

  it('H7 (2026-11-09): hop headings NAME the helper · model · effort — served stamp or not', () => {
    const { app } = loadApp();
    // The 2026-11-03 plain-language rule (no model, no effort in a heading) is
    // superseded by the operator directive: the identity the 2026-11-08 wave
    // moved INLINE onto Started belongs in the headings again. A row without a
    // served model still names everything else that WAS recorded.
    const withoutRowStamp = { ...INCIDENT_TASK, worker_model: null, worker_effort: 'medium' };
    const cases: Array<[Record<string, unknown>, string[]]> = [
      [withoutRowStamp, ['Antigravity · Gemini 3.8 Flash · high effort', 'Z-Claude · medium effort']],
      [INCIDENT_TASK, ['Antigravity · Gemini 3.8 Flash · high effort', 'Z-Claude · GLM 5.3 Flash (1M context) · medium effort']],
    ];
    for (const [task, expected] of cases) {
      const block = app.workBlock(task, { tasks: [task] } as never) as MockEl;
      const hops = classifyWorkLog(block).filter((k) => k.kind === 'hop');
      assert.deepEqual(hops.map((k) => k.text), expected, `headings: ${JSON.stringify(hops)}`);
      for (const heading of hops) {
        for (const banned of ['zclaude', 'agy']) {
          assert.ok(!heading.text.includes(banned), `heading leaked the raw cli token "${banned}"`);
        }
      }
    }
  });

  it('H8: source invariants — the producer vocabulary and the renderer keys exist', () => {
    const py = readFileSync(join(PKG_ROOT, 'scripts', 'task_telemetry.py'), 'utf8');
    for (const needle of ['"worker_switch"', '"from_model"', 'HOP_REASON_STEPS', 'payload["sub_worker"', '"--sub-worker-run"']) {
      assert.ok(py.includes(needle), `task_telemetry.py lacks ${needle}`);
    }
    assert.ok(
      py.includes('WORKER_SWITCH_FAILOVER_STEP = "The first helper stopped before finishing — another one picked the work up"'),
      'WORKER_SWITCH_FAILOVER_STEP literal drifted'
    );
    // p.worker_switch / p.sub_worker stay machine-side (brief 02 keeps them
    // out of DISPLAY text but the renderer still reads the payloads).
    for (const needle of ['p.worker_switch', 'from_model', 'p.sub_worker', 'function plainWorkerLabel', 'function plainWorkText']) {
      assert.ok(APP_SRC.includes(needle), `app.js lacks ${needle}`);
    }
  });

  it('H13 (brief 01, 2026-11-03): the switch-step TEXT is plain — no CLI name in any template; the identities ride the worker_switch payload', () => {
    const py = readFileSync(join(PKG_ROOT, 'scripts', 'task_telemetry.py'), 'utf8');
    // The operator-visible step text is composed from these templates. Every
    // template is brace-free plain language now — a {from_cli}/{to_cli}
    // placeholder (or any rendered CLI-looking token) in a template means the
    // operator reads a CLI name on the card again.
    const blockStart = py.indexOf('WORKER_SWITCH_FAILOVER_STEP');
    assert.ok(blockStart >= 0, 'WORKER_SWITCH_FAILOVER_STEP not found');
    const blockEnd = py.indexOf('}', py.indexOf('HOP_REASON_STEPS', blockStart));
    assert.ok(blockEnd > blockStart, 'HOP_REASON_STEPS block not found');
    const templates = py.slice(blockStart, blockEnd);
    assert.ok(!templates.includes('{from_cli'), 'the failover step template still interpolates from_cli');
    assert.ok(!templates.includes('{to_cli'), 'the step templates still interpolate to_cli');
    assert.ok(!/"[A-Za-z0-9._-]*claude"/i.test(templates), 'a CLI name leaked into a step template');
    // The hop/worker_switch payload (machine side) KEEPS the identities —
    // only the step TEXT went plain.
    assert.ok(py.includes('switch = {"from": stored_cli, "to": cli}'), 'the worker_switch payload dict drifted');
    assert.ok(py.includes('"worker_switch": switch'), 'the worker_switch payload key drifted');
  });

  it('H9: lane lines in a task with NO attributed event nest under their own subheading', () => {
    const { app } = loadApp();
    const task = legacyFixture();
    const events = task.events as Record<string, unknown>[];
    events.push(laneStepEvent(5, '2026-10-30T08:02:00.000Z', 'Reading the logs', KILO_SUB));
    events.push(laneStepEvent(6, '2026-10-30T08:02:30.000Z', 'Checking the fix', KILO_SUB));
    const block = app.workBlock(task as never, { tasks: [task] } as never) as MockEl;
    assertChildrenMatch(classifyWorkLog(block), [
      ['hop', 'Z-Claude · GLM X · medium effort'],
      ['line', 'Task received'],
      ['line', 'Task routed'],
      ['line', 'Started'],
      ['line', 'Reading: the inbox rules'],
      ['hop', 'Background build'],
      ['sub', 'Kilo · M1'],
      ['subline', 'Reading the logs'],
      ['subline', 'Checking the fix'],
    ]);
    // H1 stays golden — lane lines, not their absence, are the change.
    const plain = legacyFixture();
    const plainChildren = workLogChildren(app.workBlock(plain as never, { tasks: [plain] } as never) as MockEl);
    assert.deepEqual(plainChildren, LEGACY_GOLDEN);
  });

it('H10: identical (run, cli, model) groups share ONE subheading; any change reopens', () => {
    const { app } = loadApp();
    const append = (subs: Array<Record<string, unknown> | undefined>, mid?: Record<string, unknown>): MockEl => {
      const task = JSON.parse(JSON.stringify(INCIDENT_TASK)) as Record<string, unknown>;
      const events = task.events as Record<string, unknown>[];
      // (a) interleaves: kilo lane line, a zclaude line, kilo lane line again.
      if (mid && subs.length >= 2) {
        events.push(laneStepEvent(20, '2026-10-30T10:05:00.000Z', 'Noting: the lane checked in', subs[0]));
        events.push(mid);
        events.push(laneStepEvent(21, '2026-10-30T10:05:30.000Z', 'Noting: the lane checked in', subs[1]));
      } else if (mid) {
        events.push(mid);
        subs.forEach((sub, i) => events.push(laneStepEvent(20 + i, '2026-10-30T10:05:00.000Z', 'Noting: the lane checked in', sub)));
      } else {
        subs.forEach((sub, i) => events.push(laneStepEvent(20 + i, '2026-10-30T10:05:00.000Z', 'Noting: the lane checked in', sub)));
      }
      return app.workBlock(task as never, { tasks: [task] } as never) as MockEl;
    };
    // (a) kilo, zclaude line, kilo → each kilo run opens Background build heading (hop) + identity (sub); zclaude hop closes run.
    const a = classifyWorkLog(append([KILO_SUB, KILO_SUB], progressEvent(19, '2026-10-30T10:04:30.000Z', { step: 'Reading: the alerts log', worker: { cli: 'zclaude', effort: 'medium' } })));
    const aSubs = a.filter((k) => k.kind === 'sub');
    // Two kilo runs → each opens identity = 2 sub elements (headings are now 'hop', not 'sub')
    assert.equal(aSubs.length, 2, `two runs each with identity: ${JSON.stringify(aSubs)}`);
    assert.equal(aSubs[0].text, 'Kilo · M1');
    assert.equal(aSubs[1].text, 'Kilo · M1');
    // Also verify headings are 'hop'
    const aHops = a.filter((k) => k.kind === 'hop');
    assert.ok(aHops.some((h) => h.text === 'Background build'), 'Background build heading should be a hop');
    // (b) r1 then r2 → two runs, each with heading + identity.
    const b = classifyWorkLog(append([{ run: 'r1', cli: 'kilo', model: 'kilo/m1:free' }, { run: 'r2', cli: 'kilo', model: 'kilo/m1:free' }]));
    const bSubs = b.filter((k) => k.kind === 'sub');
    assert.equal(bSubs.length, 2, `r1 then r2 → two runs each with identity`);
    // (c) named r1 then bare r1 → same run; named run adds identity, bare run adds nothing.
    const c = classifyWorkLog(append([KILO_SUB, { run: 'r1' }]));
    const cSubs = c.filter((k) => k.kind === 'sub');
    assert.equal(cSubs.length, 1, `same run: identity for named, nothing for bare`);
    assert.equal(cSubs[0].text, 'Kilo · M1');
    // (d) two bare r1 lines on a FRESH task → ONE run, heading only (no cli) — heading is 'hop', not 'sub'.
    const freshTask: Record<string, unknown> = {
      task_id: 'vi-bare0000001',
      state: 'running',
      created_at: '2026-10-30T10:00:00.000Z',
      updated_at: '2026-10-30T10:06:00.000Z',
      worker_cli: null,
      worker_model: null,
      worker_effort: null,
      events: [
        laneStepEvent(1, '2026-10-30T10:00:30.000Z', 'Noting: first check', { run: 'r1' }),
        laneStepEvent(2, '2026-10-30T10:01:00.000Z', 'Noting: second check', { run: 'r1' }),
      ],
    };
    const d = classifyWorkLog(app.workBlock(freshTask, { tasks: [freshTask] } as never) as MockEl);
    const dHops = d.filter((k) => k.kind === 'hop');
    assert.equal(dHops.length, 1, `consecutive identical bare runs share one heading: ${JSON.stringify(dHops)}`);
    assert.equal(dHops[0].text, 'Background build');
  });

  it('H11: malformed and edge lane payloads degrade to plain lines, never a guessed hop', () => {
    const { app } = loadApp();
    // (a) BOTH worker and sub_worker: the lane line wins — no agy hop node.
    const taskA: Record<string, unknown> = {
      task_id: 'vi-both0000001',
      state: 'running',
      created_at: '2026-10-30T10:00:00.000Z',
      updated_at: '2026-10-30T10:06:00.000Z',
      worker_cli: 'zclaude',
      worker_model: null,
      worker_effort: 'medium',
      events: [
        progressEvent(1, '2026-10-30T10:00:30.000Z', { step: 'started', worker: { cli: 'zclaude', effort: 'medium' } }),
        progressEvent(2, '2026-10-30T10:01:00.000Z', { step: 'Peeking at the build log', worker: { cli: 'agy' }, sub_worker: { run: 'r1' } }),
      ],
    };
    const kidsA = classifyWorkLog(app.workBlock(taskA, { tasks: [taskA] } as never) as MockEl);
    assertChildrenMatch(kidsA, [
      ['hop', 'Z-Claude · medium effort'],
      ['line', 'Started'],
      ['hop', 'Background build'],
      ['subline', 'Peeking at the build log'],
    ]);
    assert.ok(!kidsA.some((k) => k.kind === 'hop' && k.text.includes('Antigravity')), 'a sub_worker line must never open an Antigravity hop');
    // (b) run:'' and a string sub_worker → plain lines, no sub nodes.
    const taskB: Record<string, unknown> = {
      ...taskA,
      task_id: 'vi-badl0000001',
      events: [
        progressEvent(1, '2026-10-30T10:00:30.000Z', { step: 'started', worker: { cli: 'zclaude', effort: 'medium' } }),
        progressEvent(2, '2026-10-30T10:01:00.000Z', { step: 'Noting: first check', sub_worker: { run: '' } }),
        progressEvent(3, '2026-10-30T10:02:00.000Z', { step: 'Noting: second check', sub_worker: 'x' }),
      ],
    };
    const kidsB = classifyWorkLog(app.workBlock(taskB, { tasks: [taskB] } as never) as MockEl);
    assertChildrenMatch(kidsB, [
      ['hop', 'Z-Claude · medium effort'],
      ['line', 'Started'],
      ['line', 'Noting: first check'],
      ['line', 'Noting: second check'],
    ]);
    // (c) a >80-char lane step keeps the fold key of its own event index.
    const taskC: Record<string, unknown> = {
      ...taskA,
      task_id: 'vi-longlane001',
      events: [
        progressEvent(1, '2026-10-30T10:00:30.000Z', { step: 'started', worker: { cli: 'zclaude', effort: 'medium' } }),
        laneStepEvent(2, '2026-10-30T10:01:00.000Z',
          'Building: the background build lane has started working through its queued work items.',
          { run: 'r1' }),
      ],
    };
    const blockC = app.workBlock(taskC, { tasks: [taskC] } as never) as MockEl;
    const rawC = workLogElements(blockC);
    const subC = rawC[rawC.length - 1];
    const btnC = findByClass(subC, 'work-line-meta-toggle')[0];
    assert.ok(btnC, 'the long lane step carries its tap-to-expand toggle');
    const handlersC = btnC.listeners.click;
    assert.ok(handlersC && handlersC.length, 'no click handler on the lane step toggle');
    handlersC[0]({});
    assert.ok(
      (app.state.expandedSteps as Set<string>).has('vi-longlane001:p1'),
      `the lane fold key must stay p<event index> (p1): ${[...(app.state.expandedSteps as Set<string>)].join(',')}`
    );
  });

it('H12: the WP-8 case-7 export renders the identity headings and plain subheadings', (t) => {
    // H12 input seam (rev 2.2): WP-8's real-lane E2E hands its ledger export here.
    const e2ePath = process.env.VI_LANE_E2E_TASK;
    const laneTask = e2ePath ? JSON.parse(readFileSync(e2ePath, 'utf8')) : LANE_E2E_FIXTURE;
    t.diagnostic('source=' + (e2ePath ? 'e2e' : 'fixture'));
    const { app } = loadApp();
    const block = app.workBlock(laneTask as never, { tasks: [laneTask] } as never) as MockEl;
    // 2026-11-09: the first hop opens with its identity heading, the hand-off
    // reads just the compact identity, and a free-stack run with a recorded cli names it.
    // Run 'logs7': Background build heading (hop), then identity "OpenCode · Beam" (sub) for opencode lines.
    // The first lane step (no cli) gets Background build heading + subline; subsequent opencode steps get identity (sub) + subline.
    assertChildrenMatch(classifyWorkLog(block), [
      ['hop', 'Antigravity · Gemini 3.8 Flash · high effort'],
      ['line', 'Started'],
      ['line', 'agy stopped before finishing, continuing on zclaude'],
      ['hop', 'Z-Claude · medium effort'],
      ['hop', 'Background build'],
      ['subline', 'has started working through its queue'],
      ['sub', 'OpenCode · Beam'],
      ['subline', 'zz wpd noop is underway'],
      ['subline', 'zz wpd noop finished'],
      ['subline', 'All queued background work has finished'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Brief 02-plain-live-lines (2026-11-03, operator feedback tt-4dad9532115a):
// displayed step/reason text goes through plainWorkText — internal ids
// (vi-/tt-/cr- hex), backlog codes (AI-\d+) and standalone WP tokens are
// masked at DISPLAY time; already-stored leaky lines read plain. The two-hop
// shape renders exactly ONE 'Started' line and headings with no cli/model
// token anywhere. Each new check is proven able to FAIL against the OLD
// renderer behavior (raw passthrough / cli-model headings).
// ---------------------------------------------------------------------------

describe('brief 02: plain-language work log (2026-11-03)', () => {
  it('B1: plainWorkText strips ids, backlog codes and WP tokens, and collapses whitespace', () => {
    const { app } = loadApp();
    const mask = app.plainWorkText as (t: unknown) => unknown;
    assert.equal(mask('WP 1 done — fixed AI-230 in vi-abc123def1234'), 'done — fixed in');
    assert.equal(mask('tt-5b12de9aa179 queued after cr-09f8e1d2'), 'queued after');
    assert.equal(mask('Resumed t-42 and kept going'), 'Resumed and kept going');
    assert.equal(mask('normal step text stays  verbatim'), 'normal step text stays verbatim');
    // A dropped token leaves no orphan space before punctuation.
    assert.equal(mask('Retried tt-5b12de9aa179, then AI-230 was fixed.'), 'Retried, then was fixed.');
    // Machine-shaped strings the mask must NOT touch beyond whitespace are
    // the payload layer's job — this helper only ever sees display text.
    assert.equal(mask(''), '');
    assert.equal(mask(null), null);
    assert.equal(mask(undefined), undefined);
    // Word boundaries: a longer word containing the pattern letters survives.
    assert.equal(mask('The WP-2 spec and its part-t4 notes'), 'The WP-2 spec and its part-t4 notes');
  });

  it('B2 (FAIL-proof a): the OLD path (raw passthrough) fails the new expectation', () => {
    const { app } = loadApp();
    const mask = app.plainWorkText as (t: unknown) => unknown;
    const leaky = 'WP 1 done — fixed AI-230 in vi-abc123def1234';
    const cleaned = mask(leaky) as string;
    assert.equal(cleaned, 'done — fixed in', 'the new mask must clean the stored line');
    // The old renderer returned payload.step verbatim; against THAT output
    // the new expectation MUST fail — proving this check discriminates.
    const oldOutput = leaky;
    assert.throws(
      () => assert.equal(oldOutput, cleaned),
      { name: 'AssertionError' },
      'the new expectation passes on the old raw passthrough — the check cannot fail'
    );
  });

  it('B3: a leaky stored step renders clean through the REAL workBlock', () => {
    const { app } = loadApp();
    const task: Record<string, unknown> = {
      task_id: 'vi-leak0000001',
      state: 'running',
      created_at: '2026-11-03T10:00:00.000Z',
      updated_at: '2026-11-03T10:05:00.000Z',
      events: [
        progressEvent(1, '2026-11-03T10:01:00.000Z', { step: 'started' }),
        progressEvent(2, '2026-11-03T10:02:00.000Z', { step: 'WP 1 updated — retried tt-5b12de9aa179, AI-230 fixed in vi-abc123def1234' }),
      ],
    };
    const block = app.workBlock(task, { tasks: [task] } as never) as MockEl;
    const all = textOf(block);
    assert.ok(all.includes('updated — retried, fixed in'), `the cleaned sentence renders: ${all}`);
    for (const banned of ['WP 1', 'AI-230', 'tt-5b12de9aa179', 'vi-abc123def1234']) {
      assert.ok(!all.includes(banned), `"${banned}" leaked onto the card`);
    }
    // The fold key layer is untouched: the raw event still carries the leak —
    // masking is display-only.
    assert.equal(
      (task.events as Array<{ payload: { step: string } }>)[1].payload.step.includes('AI-230'),
      true,
      'the stored payload must stay untouched'
    );
  });

  it('B4 (FAIL-proof b): a two-hop task renders ONE plain Started line and identity headings; the 2026-11-08 inline-identity renderer fails this', () => {
    const { app } = loadApp();
    // Current producer vocabulary (brief 01): the switch step text is plain.
    const task: Record<string, unknown> = {
      task_id: 'vi-2hop0000001',
      state: 'done',
      created_at: '2026-11-03T11:00:00.000Z',
      updated_at: '2026-11-03T11:06:00.000Z',
      worker_cli: 'zclaude',
      worker_model: 'glm-5.3-flash[1m]',
      worker_effort: 'medium',
      events: [
        receivedEvent(1, '2026-11-03T11:00:10.000Z'),
        progressEvent(2, '2026-11-03T11:00:30.000Z', { step: 'started', worker: { cli: 'agy', model: 'gemini-3.8-flash', effort: 'high' } }),
        progressEvent(3, '2026-11-03T11:02:00.000Z', {
          step: 'The first helper stopped before finishing — another one picked the work up',
          worker_switch: { from: 'agy', to: 'zclaude', failover: true, from_model: 'gemini-3.8-flash', from_effort: 'high' },
          worker: { cli: 'zclaude', effort: 'medium' },
        }),
        progressEvent(4, '2026-11-03T11:02:10.000Z', { step: 'started', worker: { cli: 'zclaude', effort: 'medium' } }),
        progressEvent(5, '2026-11-03T11:03:00.000Z', { step: 'Verifying the fix', worker: { cli: 'zclaude', effort: 'medium' } }),
      ],
    };
    const kids = classifyWorkLog(app.workBlock(task, { tasks: [task] } as never) as MockEl);
    const startedLines = kids.filter((k) => k.text.includes('Started'));
    assert.equal(startedLines.length, 1, `exactly ONE Started line: ${JSON.stringify(kids)}`);
    assert.equal(startedLines[0].text, 'Started', `the start line carries no identity: ${startedLines[0].text}`);
    const allText = kids.map((k) => k.text).join('\n');
    for (const banned of ['agy', 'zclaude']) {
      assert.ok(!allText.includes(banned), `the render leaked the raw cli token "${banned}"`);
    }
    // Identity headings (2026-11-09): the first hop names its own worker, the
    // hand-off names the one that took over (compact format, no "Took over — ").
    assertChildrenMatch(kids, [
      ['line', 'Task received'],
      ['hop', 'Antigravity · Gemini 3.8 Flash · high effort'],
      ['line', 'Started'],
      ['line', 'The first helper stopped before finishing — another one picked the work up'],
      ['hop', 'Z-Claude · GLM 5.3 Flash (1M context) · medium effort'],
      ['line', 'Verifying the fix'],
    ]);
    // FAIL-proof: the 2026-11-08 renderer (no first-hop heading, identity
    // inline on Started) MUST fail this shape.
    const oldRenderShape: Array<[ChildKind, string]> = [
      ['line', 'Task received'],
      ['line', 'Started — Antigravity · Gemini 3.8 Flash · high effort'],
      ['line', 'The first helper stopped before finishing — another one picked the work up — Z-Claude · GLM 5.3 Flash (1M context) · medium effort'],
      ['hop', 'Another helper took over (Z-Claude)'],
      ['line', 'Verifying the fix'],
    ];
    assert.throws(
      () => assertChildrenMatch(kids, oldRenderShape),
      /child/,
      'the old renderer shape passes the new expectation — the check cannot fail'
    );
  });
});

describe('model display in the work log (2026-11-08 regression fix)', () => {
  const KILO_MODEL = 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free';

  it('M1: a no-hop task opens with compact format "Devin · SWE-2 · high effort"', () => {
    const { app } = loadApp();
    const task: Record<string, unknown> = {
      task_id: 'vi-modl0000001',
      state: 'done',
      created_at: '2026-11-08T08:00:00.000Z',
      updated_at: '2026-11-08T08:05:00.000Z',
      worker_cli: 'devin',
      worker_model: 'swe-2-high',
      worker_effort: 'high',
      events: [
        receivedEvent(1, '2026-11-08T08:00:10.000Z'),
        progressEvent(2, '2026-11-08T08:00:30.000Z', { step: 'started' }),
      ],
    };
    const kids = workLogChildren(app.workBlock(task as never, { tasks: [task] } as never) as MockEl);
    assert.equal(kids[0].text, 'Devin · SWE-2 · high effort');
    assert.equal(kids[2].text, 'Started');
  });

  it('M2: the identity headings name the helper and model; Started stays plain; the kilo/ prefix is stripped', () => {
    const { app } = loadApp();
    const task: Record<string, unknown> = {
      task_id: 'vi-modl0000002',
      state: 'done',
      created_at: '2026-11-08T08:00:00.000Z',
      updated_at: '2026-11-08T08:06:00.000Z',
      worker_cli: 'kilo',
      worker_model: KILO_MODEL,
      worker_effort: null,
      events: [
        receivedEvent(1, '2026-11-08T08:00:10.000Z'),
        progressEvent(2, '2026-11-08T08:00:30.000Z', { step: 'started', worker: { cli: 'devin', model: 'swe-2-high', effort: 'high' } }),
        progressEvent(3, '2026-11-08T08:02:00.000Z', {
          step: 'Another helper took over the work',
          worker_switch: { from: 'devin', to: 'kilo', from_model: 'swe-2-high', from_effort: 'high' },
          worker: { cli: 'kilo', model: KILO_MODEL },
        }),
        progressEvent(4, '2026-11-08T08:03:00.000Z', { step: 'Checking the fix', worker: { cli: 'kilo', model: KILO_MODEL } }),
      ],
    };
    const kids = classifyWorkLog(app.workBlock(task as never, { tasks: [task] } as never) as MockEl);
    assertChildrenMatch(kids, [
      ['line', 'Task received'],
      ['hop', 'Devin · SWE-2 · high effort'],
      ['line', 'Started'],
      ['line', 'Another helper took over the work'],
      ['hop', 'Kilo · NVIDIA · Nemotron 3 Ultra 550B'],
      ['line', 'Checking the fix'],
    ]);
    assert.ok(!kids.some((k) => k.text.includes('kilo/')), 'the duplicate cli/ prefix must be stripped');
  });
});
