/**
 * Turn parts, client (SPEC-A WP-A2, 2026-11-30): a turn's answer is its
 * `answer_parts[]` in publication order, then the final. Parts render in
 * SIBLING `.turn-assistant.turn-parts` containers (never inside the final's
 * container), the work log carries one marker per part, a short status answer
 * stays a glance line, "thanks" is one Seen line, worker parts fold behind
 * "Shared earlier in this turn". Without `answer_parts` the pre-parts layout
 * (followupAskBlock) renders.
 *
 * Whole-app vm harness (trigger-turns / glance-status pattern). The app.js
 * asset is read through TURN_PARTS_APP_JS so the can-fail proofs run against a
 * mutated COPY, never the served file.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

interface Row { [k: string]: unknown }

// --- minimal DOM -----------------------------------------------------------

interface MockEl {
  tagName: string;
  nodeType: number;
  className: string;
  attrs: Record<string, string>;
  children: unknown[];
  dataset: Record<string, string>;
  style: Record<string, string>;
  hidden: boolean;
  isConnected: boolean | undefined;
  listeners: Record<string, Array<(e?: unknown) => void>>;
  setAttribute: (k: string, v: string) => void;
  addEventListener: (t: string, fn: (e?: unknown) => void) => void;
  append: (...kids: unknown[]) => void;
  replaceChildren: (...kids: unknown[]) => void;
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
    isConnected: undefined,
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
  };
  return el;
}

function textOf(node: unknown): string {
  if (node === null || node === undefined || node === false) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  const n = node as { nodeType?: number; textContent?: string; children?: unknown[] };
  if (n.nodeType === 3) return n.textContent ?? '';
  if (Array.isArray(n.children)) return n.children.map(textOf).join('');
  return '';
}

function classesOf(n: MockEl): string[] {
  const cls = String(n.className || '') + ' ' + String(n.attrs?.class || '');
  return cls.split(/\s+/).filter(Boolean);
}

function findByClass(node: unknown, cls: string): MockEl[] {
  const out: MockEl[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v as MockEl;
    if (!n || typeof n !== 'object' || !Array.isArray(n.children)) return;
    if (classesOf(n).includes(cls)) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(node);
  return out;
}

// --- app loader --------------------------------------------------------------

interface AppVm {
  renderTurnContent: (task: Row, conv: Row | undefined, newestAnswered: unknown, opts?: Row) => unknown[];
  workBlock: (task: Row, conv?: Row) => unknown;
  conversationSignature: (conv: Row) => string;
  groupCombinedTurns: (conv: Row) => { tasks: Row[] };
  state: { expanded: Set<string> };
}

function loadApp(): AppVm {
  const srcPath = process.env.TURN_PARTS_APP_JS || join(PKG_ROOT, 'public', 'app.js');
  const src = readFileSync(srcPath, 'utf8');
  const stripped = src.replace(/\nboot\(\);\s*$/, '\n');
  assert.notEqual(stripped.length, src.length, 'the trailing boot() call was not found to strip');
  const shapes = readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8');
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
    shapes + '\n' + stripped +
      '\n; return { renderTurnContent, workBlock, conversationSignature, groupCombinedTurns, state };'
  );
  return factory(
    {
      createElement: (tag: string) => makeEl(tag),
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
      addEventListener: () => {},
      removeEventListener: () => {},
      hidden: false,
      body: makeEl('body'),
      querySelector: () => null,
      getElementById: () => null,
    },
    { addEventListener: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) },
    new Map<string, string>([['vi.session_token', 'sess-tok']]),
    { userAgent: 'test' },
    { pushState: () => {}, replaceState: () => {} },
    { pathname: '/', search: '', hash: '', href: 'http://localhost/' },
    () => Promise.resolve({ status: 200, ok: true, headers: { get: () => null }, json: () => Promise.resolve({ ok: true, qa: [] }) }),
    () => ({}),
    class {},
    class {},
    { requestPermission: () => Promise.resolve('denied') },
    URL,
    (fn: () => void) => fn(),
  ) as AppVm;
}

// --- fixtures ----------------------------------------------------------------

const ASK = 'vi-a5c000000001';

function runTask(extra: Row = {}): Row {
  return {
    task_id: 'vi-run0000001',
    state: 'running',
    created_at: '2026-10-31T12:00:00Z',
    updated_at: '2026-10-31T12:05:00Z',
    request_text: 'Migrate the tables',
    events: [
      { event_id: 'e1', kind: 'task.received', payload: {}, ts: '2026-10-31T12:00:00Z' },
      { event_id: 'e2', kind: 'task.progress', payload: { step: 'Building the report' }, ts: '2026-10-31T12:01:00Z' },
      { event_id: 'e3', kind: 'task.progress', payload: { step: 'Packing it' }, ts: '2026-10-31T12:04:00Z' },
    ],
    ...extra,
  };
}

const FU = (channel: string, ack = false): Row => ({
  state: 'answered',
  requested: 'ask',
  kind: 'ask',
  decided_by: 'operator',
  reason: null,
  version: 4,
  undo_until: null,
  target_task: 'vi-run0000001',
  continued_on: null,
  answer: { ack, source: 'From the progress log', channel },
  last_error: null,
});

const PART_LINE: Row = {
  task_id: ASK,
  question: 'which tables does the migration touch?',
  answer: 'It touches invoices and payments.',
  at: '2026-10-31T12:02:00Z',
  source: 'text',
  followup: FU('part'),
};
const STATUS_LINE: Row = {
  task_id: 'vi-a5c000000002',
  question: 'how far along is it?',
  answer: 'It is copying rows.',
  at: '2026-10-31T12:03:00Z',
  source: 'text',
  followup: FU('line'),
};
const ACK_LINE: Row = {
  task_id: 'vi-a5c000000003',
  question: 'thanks!',
  answer: 'Acknowledged.',
  at: '2026-10-31T12:03:30Z',
  source: 'text',
  followup: FU('ack', true),
};

const ASK_PART: Row = {
  id: 'ask-' + ASK,
  origin: 'ask',
  order: 12,
  at: '2026-10-31T12:02:00Z',
  rev: 1,
  text: 'It touches invoices and payments.',
  question: 'which tables does the migration touch?',
  source_line: 'From the progress log',
  ask_task_id: ASK,
  folded: false,
  after_final: false,
};

const conv = (t: Row): Row => ({ conversation_id: 'vi-run0000001', state: String(t.state), updated_at: 'u', task_count: 1, latest_task_id: t.task_id, tasks: [t] });

/** The work-log lines (top-level children of the work-log element). */
function allEls(node: unknown): MockEl[] {
  const out: MockEl[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v as MockEl;
    if (!n || typeof n !== 'object' || !Array.isArray(n.children)) return;
    out.push(n);
    n.children.forEach(walk);
  };
  walk(node);
  return out;
}

function logLines(node: unknown): MockEl[] {
  const log = findByClass(node, 'work-log')[0];
  assert.ok(log, 'a work-log element is expected');
  return log.children as MockEl[];
}

after(() => {
  delete process.env.TURN_PARTS_APP_JS;
});

describe('turn parts, client (SPEC-A WP-A2)', () => {
  it('TPU1 a running turn renders its Ask part in the answer region, not under the work log', () => {
    const app = loadApp();
    const task = runTask({ glance_lines: [PART_LINE], answer_parts: [ASK_PART] });
    const nodes = app.renderTurnContent(task, conv(task), null, {});
    const blocks = findByClass(nodes, 'turn-parts');
    assert.equal(blocks.length, 1, 'exactly one .turn-parts container');
    const parts = findByClass(blocks[0], 'turn-part');
    assert.equal(parts.length, 1);
    assert.equal(parts[0].attrs.id, 'part-ask-vi-a5c000000001');
    const text = textOf(parts[0]);
    assert.ok(text.includes('You asked') && text.includes('which tables does the migration touch?'), text);
    assert.ok(text.includes('It touches invoices and payments.'), text);
    assert.ok(text.includes('Quick answer · from the progress log · the work kept going'), text);
    assert.equal(findByClass(nodes, 'fu-answer').length, 0, 'no under-the-log Ask block');
  });

  it('TPU2 the work log carries one marker per part, the status answer as a glance line, thanks as one Seen line', () => {
    const app = loadApp();
    const task = runTask({ glance_lines: [PART_LINE, STATUS_LINE, ACK_LINE], answer_parts: [ASK_PART] });
    app.state.expanded.add('vi-run0000001');
    const node = app.workBlock(task, conv(task));
    const lines = logLines(node);
    const marks = lines.filter((l) => classesOf(l).includes('fu-mark') && !classesOf(l).includes('fu-ack'));
    const partMarks = marks.filter((l) => textOf(l).includes('💬 You asked: “which tables does the migration touch?” ↓'));
    assert.equal(partMarks.length, 1, 'one marker for the part: ' + lines.map(textOf).join(' | '));
    const glance = lines.filter((l) => classesOf(l).includes('glance-line'));
    assert.equal(glance.length, 1, 'one glance line: ' + lines.map(textOf).join(' | '));
    assert.ok(textOf(glance[0]).includes('You asked: how far along is it?'), textOf(glance[0]));
    const acks = lines.filter((l) => classesOf(l).includes('fu-ack'));
    assert.equal(acks.length, 1);
    assert.ok(textOf(acks[0]).includes('“thanks!” · ✓ Seen'), textOf(acks[0]));
    const stray = lines.filter((l) => classesOf(l).includes('fu-mark') && textOf(l).includes('how far along'));
    assert.equal(stray.length, 0, 'no fu-mark mentions the status question');
  });

  it('TPU3 without answer_parts the pre-parts layout renders (followupAskBlock fallback)', () => {
    const app = loadApp();
    const task = runTask({ glance_lines: [PART_LINE] });
    const nodes = app.renderTurnContent(task, conv(task), null, {});
    const answers = findByClass(nodes, 'fu-answer');
    assert.equal(answers.length, 1);
    assert.ok(textOf(answers[0]).includes('It touches invoices and payments.'), textOf(answers[0]));
    assert.equal(findByClass(nodes, 'turn-parts').length, 0);
  });

  it('TPU4 a done turn: parts before the final, folded worker parts behind "Shared earlier in this turn", an after-close Ask after the final', () => {
    const app = loadApp();
    const workerPart: Row = {
      id: 'w-vi-run0000001-plan', origin: 'worker', order: 5, at: '2026-10-31T12:01:30Z', rev: 2,
      text: 'Plan: invoices first, then payments.', title: 'Plan', folded: true, after_final: false,
    };
    const task = runTask({
      state: 'done',
      result_summary: 'All tables migrated.',
      events: [
        { event_id: 'e1', kind: 'task.received', payload: {}, ts: '2026-10-31T12:00:00Z' },
        { event_id: 'e2', kind: 'task.progress', payload: { step: 'Building the report' }, ts: '2026-10-31T12:01:00Z' },
        { event_id: '20', kind: 'task.completed', payload: {}, ts: '2026-10-31T12:04:00Z' },
      ],
      answer_parts: [workerPart, { ...ASK_PART, order: 30, after_final: true }],
      glance_lines: [PART_LINE],
    });
    const nodes = app.renderTurnContent(task, conv(task), null, {}) as MockEl[];
    const isParts = (n: MockEl) => classesOf(n).includes('turn-parts');
    const idxFirst = nodes.findIndex(isParts);
    const idxFinal = nodes.findIndex((n) => n && classesOf(n).includes('turn-assistant') && !isParts(n));
    const idxSecond = nodes.map((n, i) => (n && isParts(n) ? i : -1)).filter((i) => i >= 0)[1];
    assert.ok(idxFirst >= 0 && idxFinal >= 0 && idxSecond !== undefined, [idxFirst, idxFinal, idxSecond].join());
    assert.ok(idxFirst < idxFinal && idxFinal < idxSecond, 'order: parts < final < after-final parts: ' + [idxFirst, idxFinal, idxSecond]);
    const first = nodes[idxFirst];
    const folded = findByClass(first, 'turn-parts-folded');
    assert.equal(folded.length, 1);
    assert.ok(textOf(findByClass(folded[0], 'work')[0]).includes('Shared earlier in this turn · 1'), textOf(folded[0]));
    const body = findByClass(folded[0], 'turn-parts-folded-body')[0];
    assert.equal(body.hidden, true);
    assert.ok(textOf(body).includes('Plan: invoices first, then payments.'), textOf(body));
    const second = textOf(nodes[idxSecond]);
    assert.ok(second.includes('Quick answer · from the progress log'), second);
    assert.ok(!second.includes('the work kept going'), second);
  });

  it('TPU5 a worker part\'s event is not its own work-log line; its marker is', () => {
    const app = loadApp();
    const task = runTask({
      events: [
        { event_id: 'e1', kind: 'task.received', payload: {}, ts: '2026-10-31T12:00:00Z' },
        { event_id: 'e2', kind: 'task.progress', payload: { step: 'Building the report' }, ts: '2026-10-31T12:01:00Z' },
        { event_id: 'e9', kind: 'task.result_ready', payload: { part: { key: 'plan', rev: 1, title: 'Plan' } }, ts: '2026-10-31T12:01:30Z' },
        { event_id: 'e3', kind: 'task.progress', payload: { step: 'Packing it' }, ts: '2026-10-31T12:04:00Z' },
      ],
      answer_parts: [{
        id: 'w-vi-run0000001-plan', origin: 'worker', order: 5, at: '2026-10-31T12:01:30Z', rev: 1,
        text: 'Plan: invoices first, then payments.', title: 'Plan', folded: false, after_final: false,
      }],
    });
    app.state.expanded.add('vi-run0000001');
    const node = app.workBlock(task, conv(task));
    const lines = logLines(node);
    const all = lines.map(textOf).join(' | ');
    assert.ok(!all.includes('Result ready'), all);
    const marks = lines.filter((l) => classesOf(l).includes('fu-mark'));
    assert.equal(marks.length, 1, all);
    assert.ok(textOf(marks[0]).includes('📌 Shared: Plan ↓'), textOf(marks[0]));
  });

  it('TPU8 without answer_parts a worker part\'s event is still not a work-log line', () => {
    const app = loadApp();
    const task = runTask({
      events: [
        { event_id: 'e1', kind: 'task.received', payload: {}, ts: '2026-10-31T12:00:00Z' },
        { event_id: 'e2', kind: 'task.progress', payload: { step: 'Building the report' }, ts: '2026-10-31T12:01:00Z' },
        { event_id: 'e9', kind: 'task.result_ready', payload: { part: { key: 'plan', rev: 1, title: 'Plan' } }, ts: '2026-10-31T12:01:30Z' },
        { event_id: 'e3', kind: 'task.progress', payload: { step: 'Packing it' }, ts: '2026-10-31T12:04:00Z' },
      ],
    });
    app.state.expanded.add('vi-run0000001');
    const node = app.workBlock(task, conv(task));
    const all = logLines(node).map(textOf).join(' | ');
    assert.ok(!all.includes('Result ready'), all);
  });

  it('TPU6 a grouped turn shows the union of its members\' parts', () => {
    const app = loadApp();
    const A = 'vi-aaaaaaaaaaaa';
    const B = 'vi-bbbbbbbbbbbb';
    const NOW = '2026-10-22T10:00:00.000Z';
    const marker = { kind: 'task.progress', ts: NOW, payload: { turn_group: 'turn-1', turn_tasks: [A, B], step: 'turn marker' } };
    const base = (id: string, extra: Row): Row => ({
      task_id: id, state: 'running', created_at: NOW, updated_at: NOW,
      events: [marker, { kind: 'task.progress', ts: NOW, payload: { step: 'working ' + id } }],
      source: 'voice', request_text: 'test request', input_requests: [], attachments: [], snap_event_ids: [],
      ...extra,
    });
    const c: Row = {
      conversation_id: 'vi-test1', state: 'running', updated_at: NOW, task_count: 2,
      tasks: [
        base(A, { answer_parts: [{ ...ASK_PART, id: 'ask-A', order: 10 }] }),
        base(B, { answer_parts: [{ ...ASK_PART, id: 'ask-B', order: 5 }, { ...ASK_PART, id: 'ask-A', order: 10 }] }),
      ],
    };
    const grouped = app.groupCombinedTurns(c);
    assert.equal(grouped.tasks.length, 1);
    const ids = (grouped.tasks[0].answer_parts as Row[]).map((p) => p.id);
    assert.deepEqual(ids, ['ask-B', 'ask-A']);
  });

  it('TPU7 the render signature covers parts', () => {
    const app = loadApp();
    const sig = (parts?: Row[]) => app.conversationSignature(conv(runTask(parts === undefined ? {} : { answer_parts: parts })));
    const base = sig();
    assert.equal(sig([]), base, 'an empty answer_parts keeps the legacy signature');
    const one = sig([ASK_PART]);
    assert.notEqual(one, base, 'a first part changes the signature');
    assert.equal(sig([{ ...ASK_PART }]), one, 'identical parts keep it');
    assert.notEqual(sig([{ ...ASK_PART, rev: 2 }]), one, 'a revision re-renders');
    assert.notEqual(sig([ASK_PART, { ...ASK_PART, id: 'ask-vi-a5c000000009', order: 13 }]), one, 'a second part re-renders');
  });

  it('TPU9 an ask part renders as ONE framed question-and-answer card, class-styled and with a tap-to-expand question', () => {
    const app = loadApp();
    const words = Array.from({ length: 64 }, (_, i) => 'word' + i);
    const fullQ = words.join(' ');
    const askPart: Row = { ...ASK_PART, question: fullQ, text: '- one\n- two\n- three' };
    const task = runTask({ glance_lines: [{ ...PART_LINE, question: fullQ }], answer_parts: [askPart] });
    const nodes = app.renderTurnContent(task, conv(task), null, {});
    const cards = findByClass(nodes, 'ask-card');
    assert.equal(cards.length, 1, 'exactly one .ask-card');
    const card = cards[0];
    const qRows = findByClass(card, 'ask-card-q');
    assert.equal(qRows.length, 1, 'one .ask-card-q row');
    const labels = findByClass(qRows[0], 'label');
    assert.equal(labels.length, 1);
    assert.equal(textOf(labels[0]), 'You asked');
    const qs = findByClass(qRows[0], 'question');
    assert.equal(qs.length, 1, 'one .question');
    assert.ok(textOf(qs[0]).endsWith('\u2026\u201d'), 'a long question is cut at a word boundary: ' + textOf(qs[0]));
    assert.ok(textOf(qs[0]).length < fullQ.length);
    assert.equal(findByClass(card, 'ask-card-rule').length, 1, 'one .ask-card-rule divider');
    assert.equal(allEls(card).filter((e) => e.tagName === 'LI').length, 3, 'three list items');
    const styled = allEls(card).filter((e) => e.attrs.style !== undefined || Object.keys(e.style).length > 0);
    assert.equal(styled.length, 0, 'no inline styles inside the card');
    assert.ok(findByClass(card, 'ask-card-foot')[0], 'footer carries .ask-card-foot');
    assert.ok(textOf(card).includes('Quick answer \u00b7 from the progress log'), textOf(card));
    // tap the cut question: it expands to the full text
    (qs[0].listeners.click || []).forEach((fn) => fn());
    assert.ok(textOf(qs[0]).includes('word63') && !textOf(qs[0]).includes('\u2026'), textOf(qs[0]));
  });

  it('TPU10 a non-ask part renders WITHOUT the ask-card frame', () => {
    const app = loadApp();
    const worker: Row = { id: 'part-w1', origin: 'worker', order: 3, at: '2026-10-31T12:02:00Z', rev: 1, title: 'Plan', text: 'Step one then two.', folded: false, after_final: false };
    const task = runTask({ answer_parts: [worker] });
    const nodes = app.renderTurnContent(task, conv(task), null, {});
    assert.equal(findByClass(nodes, 'turn-part').length, 1);
    assert.equal(findByClass(nodes, 'ask-card').length, 0, 'no ask-card on a worker part');
    assert.ok(textOf(nodes).includes('Plan'));
  });

  it('TPU11 (2026-12-06 turn-timing) each part card carries its .part-timing arrival line, and an Ask keeps its foot line after it', () => {
    const app = loadApp();
    const workerPart: Row = {
      id: 'w-vi-run0000001-plan', origin: 'worker', order: 5, at: '2026-10-31T12:01:30Z', rev: 1,
      text: 'Plan: invoices first, then payments.', title: 'Plan', folded: false, after_final: false,
    };
    const task = runTask({
      state: 'done',
      result_summary: 'All tables migrated.',
      events: [
        { event_id: 'e1', kind: 'task.received', payload: {}, ts: '2026-10-31T12:00:00Z' },
        { event_id: 'e2', kind: 'task.progress', payload: { step: 'Building the report' }, ts: '2026-10-31T12:01:00Z' },
        { event_id: '20', kind: 'task.completed', payload: {}, ts: '2026-10-31T12:04:00Z' },
      ],
      answer_parts: [workerPart, ASK_PART],
      glance_lines: [PART_LINE],
    });
    const nodes = app.renderTurnContent(task, conv(task), null, {});
    const parts = findByClass(nodes, 'turn-part');
    assert.equal(parts.length, 2, 'one card per part');
    const timing = findByClass(nodes, 'part-timing');
    assert.equal(timing.length, 2, 'one arrival line per part card');
    for (const line of timing) {
      const text = textOf(line);
      assert.ok(/^Shared /.test(text), 'the line opens with the shared stamp: ' + text);
      assert.ok(text.includes('into the turn') || text.includes('after the answer'), text);
      assert.ok(!text.includes('NaN') && !text.includes('Invalid'), text);
    }
    // A worker part: the line sits directly under its title heading.
    const workerCard = parts.find((p) => findByClass(p, 'ask-card').length === 0)!;
    const kids = workerCard.children as MockEl[];
    const headingAt = kids.findIndex((k) => classesOf(k).includes('answer-heading'));
    const timingAt = kids.findIndex((k) => classesOf(k).includes('part-timing'));
    assert.ok(headingAt >= 0 && timingAt === headingAt + 1, 'arrival line directly under the part title: ' + kids.map((k) => classesOf(k).join('.') || textOf(k)).join(' | '));
    // An Ask part keeps its foot line, and the arrival line renders before it.
    const askCard = parts.find((p) => classesOf(p).includes('ask-card'))!;
    const foot = findByClass(askCard, 'ask-card-foot');
    assert.equal(foot.length, 1, 'the Ask foot line survives');
    const askKids = askCard.children as MockEl[];
    const askTimingAt = askKids.findIndex((k) => classesOf(k).includes('part-timing'));
    const footAt = askKids.indexOf(foot[0]);
    assert.ok(askTimingAt >= 0 && footAt > askTimingAt, 'the arrival line renders before the foot line, not instead of it');
  });

  it('TPU12 (2026-12-06 turn-timing) without parsable stamps a part renders no arrival line, never NaN', () => {
    const app = loadApp();
    const workerPart: Row = {
      id: 'w-vi-run0000001-plan', origin: 'worker', order: 5, at: 'garbage', rev: 1,
      text: 'Plan: invoices first, then payments.', title: 'Plan', folded: false, after_final: false,
    };
    const task = runTask({ created_at: 'not-a-timestamp', answer_parts: [workerPart] });
    const nodes = app.renderTurnContent(task, conv(task), null, {});
    assert.equal(findByClass(nodes, 'part-timing').length, 0, 'unparsable stamps -> the line is omitted');
    assert.ok(!textOf(nodes).includes('NaN'));
  });
});
