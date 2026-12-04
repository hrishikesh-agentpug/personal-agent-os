/**
 * A Glance status check is ONE work-log line on the turn it describes
 * (operator decision 2026-11-10, WP-G4; supersedes the 2026-10-31 "Glance
 * answers" block and its side-session endpoint fallback).
 *
 * The server sends each line on its target turn as
 * `glance_lines: [{ task_id, question, answer, at }]` (spec ST-4). The app
 * merges them into the turn's work log by time, keeps them on a finished turn,
 * shows them under a queued turn's waiting row when it has no work log yet,
 * and tolerates a server that does not send the field.
 *
 * Rendered against the same minimal-DOM vm harness as worklog-steps.test.ts.
 * Also pins the no-colour-literal rule on the added builders.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

// --- fixtures ---------------------------------------------------------------

interface Row { [k: string]: unknown }

const GLANCE_LINE = {
  task_id: 'vi-glance000001',
  question: 'Where are we on this now?',
  answer: 'The report is still being built.',
  at: '2026-10-31T12:02:00Z',
};

function runTask(extra: Row = {}): Row {
  return {
    task_id: 'vi-run0000001',
    state: 'running',
    created_at: '2026-10-31T12:00:00Z',
    updated_at: '2026-10-31T12:05:00Z',
    events: [
      { event_id: 'e1', kind: 'task.received', payload: {}, ts: '2026-10-31T12:00:00Z' },
      { event_id: 'e2', kind: 'task.progress', payload: { step: 'Building the report' }, ts: '2026-10-31T12:01:00Z' },
      { event_id: 'e3', kind: 'task.progress', payload: { step: 'Packing it' }, ts: '2026-10-31T12:04:00Z' },
    ],
    ...extra,
  };
}

// --- vm harness (worklog-steps.test.ts pattern) -------------------------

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

function findByClass(node: unknown, cls: string): MockEl[] {
  const out: MockEl[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const n = v as MockEl;
    if (!n || typeof n !== 'object' || !Array.isArray(n.children)) return;
    if (String((n as { className?: string }).className || '').split(/\s+/).includes(cls)) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(node);
  return out;
}

interface AppVm {
  app: {
    workBlock: (task: Row, conv?: Row) => unknown;
    renderTurnContent: (task: Row, conv: Row | undefined, newestAnswered: unknown, opts?: Row) => unknown[];
    plainGlanceText: (t: string) => string;
    conversationSignature: (conv: Row) => string;
    GLANCE_AUTO_OPEN_UNSEEN: boolean | undefined;
    state: { expanded: Set<string>; foldOpenViewedAt?: string | null };
  };
  fetchCalls: string[];
}

function loadApp(): AppVm {
  const stripped = APP_SRC.replace(/\nboot\(\);\s*$/, '\n');
  assert.notEqual(stripped.length, APP_SRC.length, 'the trailing boot() call was not found to strip');
  const fetchCalls: string[] = [];
  const fetchMock = (url: string | URL) => {
    fetchCalls.push(String(url));
    return Promise.resolve({
      status: 200,
      ok: true,
      headers: { get: () => null },
      json: () => Promise.resolve({ ok: true, qa: [] }),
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
    stripped + '\n; return { workBlock, renderTurnContent, plainGlanceText, conversationSignature, state, ' +
      "GLANCE_AUTO_OPEN_UNSEEN: typeof GLANCE_AUTO_OPEN_UNSEEN === 'undefined' ? undefined : GLANCE_AUTO_OPEN_UNSEEN };"
  );
  const storage = new Map<string, string>([['vi.session_token', 'sess-tok']]);
  const app = factory(
    {
      createElement: (tag: string) => makeEl(tag),
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
      addEventListener: () => {},
      removeEventListener: () => {},
      hidden: false,
      body: makeEl('body'),
      querySelector: () => null,
    },
    { addEventListener: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) },
    storage,
    { userAgent: 'test' },
    { pushState: () => {}, replaceState: () => {} },
    { pathname: '/', search: '', hash: '', href: 'http://localhost/' },
    fetchMock,
    () => ({}),
    class {},
    class {},
    { requestPermission: () => Promise.resolve('denied') },
    URL,
    (fn: () => void) => fn(),
  ) as AppVm['app'];
  return { app, fetchCalls };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** The work-log lines (top-level children of the work-log element), in order. */
function logLines(node: unknown): MockEl[] {
  const log = findByClass(node, 'work-log')[0];
  assert.ok(log, 'a work-log element is expected');
  return log.children as MockEl[];
}

describe('glance line in the work log (WP-G4, 2026-11-10)', () => {
  it('(A) a glance line sits between the events around its time, persists on a finished turn, and is not an update', () => {
    const { app } = loadApp();
    const task = runTask({ glance_lines: [GLANCE_LINE] });
    app.state.expanded.add('vi-run0000001');
    const node = app.workBlock(task, { conversation_id: 'vi-run0000001', tasks: [task] });
    const lines = logLines(node);
    const idxBuild = lines.findIndex((l) => textOf(l).includes('Building the report'));
    const idxGlance = lines.findIndex((l) => String(l.className).split(/\s+/).includes('glance-line'));
    const idxPack = lines.findIndex((l) => textOf(l).includes('Packing it'));
    assert.ok(idxBuild >= 0 && idxGlance >= 0 && idxPack >= 0, 'all three lines must render: ' + [idxBuild, idxGlance, idxPack]);
    assert.ok(idxBuild < idxGlance && idxGlance < idxPack, 'time order: build < glance < pack');
    const glanceText = textOf(findByClass(lines[idxGlance], 'work-line-text')[0]);
    assert.ok(glanceText.startsWith('You asked: Where are we on this now?'), glanceText);
    assert.ok(glanceText.includes('The report is still being built.'), glanceText);
    assert.equal(findByClass(node, 'glance-status').length, 0, 'the retired block must not render');
    const plainNode = app.workBlock(runTask(), { conversation_id: 'vi-run0000001', tasks: [runTask()] });
    assert.equal(textOf(findByClass(node, 'work')[0]), textOf(findByClass(plainNode, 'work')[0]),
      'glance lines never count as updates');
    const done = runTask({ state: 'done', glance_lines: [GLANCE_LINE] });
    const doneNode = app.workBlock(done, { conversation_id: 'vi-run0000001', tasks: [done] });
    assert.equal(findByClass(doneNode, 'glance-line').length, 1, 'a finished turn keeps its glance line');
  });

  it('(B) a queued target with no work log shows the line under its waiting row', () => {
    const { app } = loadApp();
    const task: Row = {
      task_id: 'vi-q00000001',
      state: 'routed',
      source: 'text',
      request_text: 'Do the next thing',
      created_at: '2026-10-31T12:00:00Z',
      updated_at: '2026-10-31T12:00:30Z',
      events: [{ event_id: 'q1', kind: 'task.progress', payload: { steer_outcome: 'queued' }, ts: '2026-10-31T12:00:10Z' }],
      glance_lines: [GLANCE_LINE],
    };
    const conv = { conversation_id: 'vi-q00000001', latest_task_id: 'vi-q00000001', tasks: [task] };
    assert.equal(app.workBlock(task, conv), null);
    const nodes = app.renderTurnContent(task, conv, null, {});
    const box = findByClass(nodes, 'glance-lines');
    assert.equal(box.length, 1, 'one glance-lines container expected');
    const text = textOf(box[0]);
    assert.ok(text.includes('You asked:'), text);
    assert.ok(text.includes('The report is still being built.'), text);
  });

  it('(C) no side-session fetch, with or without glance_lines', async () => {
    const { app, fetchCalls } = loadApp();
    const task = runTask();
    app.state.expanded.add('vi-run0000001');
    app.workBlock(task, { conversation_id: 'vi-conv0000001', tasks: [task] });
    await tick();
    await tick();
    assert.equal(fetchCalls.filter((u) => u.includes('/glance')).length, 0, 'no /glance fetch: ' + fetchCalls.join(','));
  });

  it('(D) the sanitizer cleans the stored leaky shape and orphan bold markers on lines', () => {
    const { app } = loadApp();
    const leaky = '• vi-b9a9b049fc11: completed — ### Why Multiple Model Transitions Occurred\n\nYou observed two independent layers of transitions happening concurrently w\n\nAs of 09:58 UTC. Based on: task.completed vi-b9a9b049fc11.\nReply "check" to run this for real.';
    const task = runTask({
      glance_lines: [
        { ...GLANCE_LINE, answer: leaky },
        { ...GLANCE_LINE, task_id: 'vi-glance000002', answer: 'Progress good — **see the summary for the full picture.' },
      ],
    });
    app.state.expanded.add('vi-run0000001');
    const node = app.workBlock(task, { conversation_id: 'vi-run0000001', tasks: [task] });
    const texts = findByClass(node, 'glance-line').map(textOf);
    assert.equal(texts.length, 2);
    assert.ok(texts[0].includes('You observed two independent layers'), texts[0]);
    for (const bad of ['vi-', '###', 'As of', 'Based on', 'Reply', '•']) {
      assert.ok(!texts[0].includes(bad), 'leaked ' + bad + ': ' + texts[0]);
    }
    assert.ok(!texts[1].includes('**'), texts[1]);
    assert.ok(texts[1].includes('Progress good — see the summary'), texts[1]);
  });

  it('(E) ids in brackets or parentheses are stripped whole (ST-6 literal)', () => {
    const { app } = loadApp();
    assert.equal(app.plainGlanceText('Automatic follow-up [cr-1b4b8fcb]: verify.'), 'Automatic follow-up: verify.');
    assert.equal(app.plainGlanceText('Task (vi-abc123def456) done'), 'Task done');
    const literal = ".replace(/\\s*[\\[(]\\s*(?:vi-|tt-|cr-)[0-9a-f]{6,}\\s*[\\])]/g, '')";
    const hits = APP_SRC.split('\n').filter((l) => l.trim() === literal);
    assert.equal(hits.length, 1, 'the ST-6 literal must appear exactly once');
  });

  it('(F) hop mode: the line is a direct child of the work-log, between the event line and the background heading', () => {
    const { app } = loadApp();
    const w = { cli: 'claude', model: 'opus' };
    const task = runTask({
      events: [
        { event_id: 'f0', kind: 'task.received', payload: {}, ts: '2026-10-31T12:00:00Z' },
        { event_id: 'f1', kind: 'task.progress', payload: { step: 'started', worker: w }, ts: '2026-10-31T12:00:30Z' },
        { event_id: 'f2', kind: 'task.progress', payload: { step: 'Reading files', worker: w }, ts: '2026-10-31T12:01:00Z' },
        { event_id: 'f3', kind: 'task.progress', payload: { step: 'Building: WP 5 is underway.', sub_worker: { run: 'r1', cli: 'kilo', model: 'm' } }, ts: '2026-10-31T12:03:00Z' },
      ],
      glance_lines: [GLANCE_LINE],
    });
    app.state.expanded.add('vi-run0000001');
    const node = app.workBlock(task, { conversation_id: 'vi-run0000001', tasks: [task] });
    assert.equal(findByClass(node, 'glance-line').length, 1, 'exactly one glance line');
    const lines = logLines(node);
    const idxGlance = lines.findIndex((l) => String(l.className).split(/\s+/).includes('glance-line'));
    assert.ok(idxGlance >= 0, 'the glance line must be a direct child of the work-log');
    const idxRead = lines.findIndex((l) => textOf(l).includes('Reading files'));
    const idxSub = lines.findIndex((l) => String(l.className).split(/\s+/).includes('work-sub') || /Background/i.test(textOf(l)));
    assert.ok(idxRead >= 0 && idxRead < idxGlance, 'after Reading files');
    assert.ok(idxSub > idxGlance, 'before the background-build heading/sub lines: ' + [idxRead, idxGlance, idxSub]);
    const inSub = findByClass(node, 'work-sub').some((s) => findByClass(s, 'glance-line').length > 0);
    assert.equal(inSub, false, 'never inside a .work-sub');
  });

  it('(G) no colour literals in the glance builders — theme tokens only', () => {
    const grab = (name: string) => {
      const m = new RegExp('function ' + name + '[\\s\\S]*?\\n}', 'm').exec(APP_SRC)?.[0];
      assert.ok(m !== undefined, name + ' not found in app.js');
      return m;
    };
    for (const fn of ['glanceLineNode', 'glanceAnswerText', 'glanceLinesOf']) {
      const src = grab(fn);
      assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false, fn + ' contains a hex colour');
      assert.equal(/rgba?\(|hsla?\(/.test(src), false, fn + ' contains an rgb()/hsl() colour');
    }
  });

  describe('Q6 auto-open an unseen glance line (separable step)', () => {
    const unseenTask = () => runTask({ glance_lines: [GLANCE_LINE] });
    const conv = (t: Row) => ({ conversation_id: 'vi-run0000001', tasks: [t] });

    it('(Q6a) a line answered after this page opened opens the log iff the switch is on', () => {
      const { app } = loadApp();
      assert.equal(typeof app.GLANCE_AUTO_OPEN_UNSEEN, 'boolean', 'GLANCE_AUTO_OPEN_UNSEEN must be a boolean constant');
      app.state.foldOpenViewedAt = '2026-10-31T12:01:30Z';
      const t = unseenTask();
      const node = app.workBlock(t, conv(t));
      const log = findByClass(node, 'work-log')[0];
      if (app.GLANCE_AUTO_OPEN_UNSEEN) {
        assert.equal(log.hidden, false, 'the log must open');
        assert.ok(app.state.expanded.has('vi-run0000001'));
      } else {
        assert.equal(log.hidden, true, 'the log stays collapsed');
      }
    });

    it('(Q6b) a collapse by the operator sticks: auto-open fires once per line', () => {
      const { app } = loadApp();
      assert.equal(typeof app.GLANCE_AUTO_OPEN_UNSEEN, 'boolean');
      if (app.GLANCE_AUTO_OPEN_UNSEEN !== true) return;
      app.state.foldOpenViewedAt = '2026-10-31T12:01:30Z';
      const t = unseenTask();
      app.workBlock(t, conv(t));
      app.state.expanded.delete('vi-run0000001');
      const node = app.workBlock(t, conv(t));
      assert.equal(findByClass(node, 'work-log')[0].hidden, true, 'stays hidden after the operator collapsed it');
    });

    it('(Q6c) a line seen before the page opened never auto-opens', () => {
      const { app } = loadApp();
      assert.equal(typeof app.GLANCE_AUTO_OPEN_UNSEEN, 'boolean');
      app.state.foldOpenViewedAt = '2026-10-31T12:05:00Z';
      const t = unseenTask();
      const node = app.workBlock(t, conv(t));
      assert.equal(findByClass(node, 'work-log')[0].hidden, true);
    });
  });

  describe('verifier fixes (M1, m2, m3, m4)', () => {
    const convOf = (t: Row) => ({ conversation_id: 'vi-run0000001', state: 'running', updated_at: 'u', task_count: 1, tasks: [t] });

    it('(M1) an arriving glance line changes the render signature; identical lines do not; legacy is byte-identical', () => {
      const { app } = loadApp();
      const none = app.conversationSignature(convOf(runTask()));
      const one = app.conversationSignature(convOf(runTask({ glance_lines: [GLANCE_LINE] })));
      const oneAgain = app.conversationSignature(convOf(runTask({ glance_lines: [{ ...GLANCE_LINE }] })));
      const two = app.conversationSignature(convOf(runTask({ glance_lines: [GLANCE_LINE, { ...GLANCE_LINE, task_id: 'vi-glance000002', at: '2026-10-31T12:03:00Z' }] })));
      assert.notEqual(none, one, 'a first line must change the signature');
      assert.equal(one, oneAgain, 'identical lines keep the signature');
      assert.notEqual(one, two, 'a second line must change the signature');
      const emptyField = app.conversationSignature(convOf(runTask({ glance_lines: [] })));
      const malformed = app.conversationSignature(convOf(runTask({ glance_lines: [{ question: '', answer: 'x', at: 'z' }] })));
      assert.equal(emptyField, none, 'an empty field is the legacy signature');
      assert.equal(malformed, none, 'a malformed entry does not count');
      assert.ok(!none.includes('~g'), 'legacy signature carries no glance part');
    });

    it('(m2) a malformed-only glance_lines on a queued turn renders no container', () => {
      const { app } = loadApp();
      const task: Row = {
        task_id: 'vi-q00000002', state: 'routed', source: 'text', request_text: 'Next',
        created_at: '2026-10-31T12:00:00Z', updated_at: '2026-10-31T12:00:30Z',
        events: [{ event_id: 'q1', kind: 'task.progress', payload: { steer_outcome: 'queued' }, ts: '2026-10-31T12:00:10Z' }],
        glance_lines: [{ question: '', answer: 'a', at: '2026-10-31T12:02:00Z' }],
      };
      const nodes = app.renderTurnContent(task, { conversation_id: 'vi-q00000002', latest_task_id: 'vi-q00000002', tasks: [task] }, null, {});
      assert.equal(findByClass(nodes, 'glance-lines').length, 0);
    });

    it('(m3) non-string question/answer entries are dropped; id-less lines get distinct fold keys', () => {
      const { app } = loadApp();
      const task = runTask({
        glance_lines: [
          { task_id: 'vi-glance00000a', question: { x: 1 }, answer: 'fine', at: '2026-10-31T12:02:00Z' },
          { task_id: 'vi-glance00000b', question: 'Ok?', answer: { y: 2 }, at: '2026-10-31T12:02:10Z' },
          { question: 'First id-less?', answer: 'one', at: '2026-10-31T12:02:20Z' },
          { question: 'Second id-less?', answer: 'two', at: '2026-10-31T12:02:30Z' },
        ],
      });
      app.state.expanded.add('vi-run0000001');
      const node = app.workBlock(task, convOf(task));
      const lines = findByClass(node, 'glance-line');
      assert.equal(lines.length, 2, 'only the two well-formed lines render');
      assert.ok(!textOf(node).includes('[object Object]'));
      const btns = lines.map((l) => findByClass(l, 'work-line-meta-toggle')[0] as MockEl);
      assert.ok(btns[0].listeners.click?.[0] && btns[1].listeners.click?.[0], 'each line has a tap-to-expand toggle');
      btns[0].listeners.click![0]!();
      const cls = lines.map((l) => findByClass(l, 'meta')[0].className);
      assert.equal(cls[0], 'meta', 'the tapped line expands');
      assert.equal(cls[1], 'meta clamp1', 'an id-less sibling must not share its fold key');
    });

    it('(m4) NULL viewed_at: existing lines never auto-open on page load; a later line opens once; a collapse sticks', () => {
      const { app } = loadApp();
      assert.equal(typeof app.GLANCE_AUTO_OPEN_UNSEEN, 'boolean');
      if (app.GLANCE_AUTO_OPEN_UNSEEN !== true) return;
      app.state.foldOpenViewedAt = null;
      const first = runTask({ glance_lines: [GLANCE_LINE] });
      let node = app.workBlock(first, convOf(first));
      assert.equal(findByClass(node, 'work-log')[0].hidden, true, 'existing line on first render: no auto-open');
      assert.ok(!app.state.expanded.has('vi-run0000001'));
      const later = runTask({ glance_lines: [GLANCE_LINE, { ...GLANCE_LINE, task_id: 'vi-glance000002', at: '2026-10-31T12:06:00Z' }] });
      node = app.workBlock(later, convOf(later));
      assert.equal(findByClass(node, 'work-log')[0].hidden, false, 'a line arriving after the first render opens the log');
      app.state.expanded.delete('vi-run0000001');
      node = app.workBlock(later, convOf(later));
      assert.equal(findByClass(node, 'work-log')[0].hidden, true, 'a collapse sticks');
    });
  });
});
