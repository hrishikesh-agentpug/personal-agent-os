/**
 * Progress-fulltext wave (2026-10-18, operator request): a task.progress
 * step now carries the FULL plain-language update, so a long step (>80
 * chars) in the PWA work log clamps to one line and expands on tap, while a
 * short step renders byte-identical to the plain-text form. Three pins:
 *  (a) a long step renders the workLineMeta-style toggle (`.meta clamp1`
 *      collapsed, `.meta` expanded, aria state) and the full text survives
 *      both states;
 *  (b) a short step renders no toggle and no clamp classes;
 *  (c) a long step starting with "Verifying" still yields the phase word
 *      via phaseFromStep (the prefix is load-bearing).
 * vm-level render of workBlock against the whole-file loader pattern of
 * worklog-steps.test.ts (minimal-DOM harness).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

const LONG_STEP =
  'Verifying the delivery slots against your calendar — the 6 pm window overlaps ' +
  'the school run, so I am moving the order to the 7:30 pm slot and re-checking ' +
  'the driver note before it confirms.';
assert.ok(LONG_STEP.length > 80, 'fixture must exceed the clamp threshold');

const SHORT_STEP = 'Checking the delivery slots now';

// --- minimal-DOM harness (worklog-steps.test.ts pattern) ----------------------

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

function textOf(node: unknown): string {
  if (node === null || node === undefined || node === false) return '';
  const n = node as { nodeType?: number; textContent?: string; children?: unknown[] };
  if (n.nodeType === 3) return n.textContent ?? '';
  if (Array.isArray(n.children)) return n.children.map(textOf).join('');
  return '';
}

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
    phaseFromStep: (step: string | null) => string | null;
    state: { expanded: Set<string>; expandedSteps: Set<string> };
  };
}

function loadApp(): AppVm {
  const stripped = APP_SRC.replace(/\nboot\(\);\s*$/, '\n');
  assert.notEqual(stripped.length, APP_SRC.length, 'the trailing boot() call was not found to strip');
  const fetchMock = () =>
    Promise.resolve({
      status: 200,
      ok: true,
      blob: () => Promise.resolve({}),
    });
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
      '\n; return { workBlock, latestProgressStep, phaseFromStep, state };'
  );
  const storage = new Map<string, string>([['vi.session_token', 'sess-tok']]);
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
  return { app };
}

function makeTask(events: unknown[]): Record<string, unknown> {
  return {
    task_id: 'vi-step01',
    state: 'running',
    created_at: '2026-10-18T10:00:00.000Z',
    updated_at: '2026-10-18T10:05:00.000Z',
    events,
  };
}

describe('progress step display (vm)', () => {
  it('(a) a long step renders clamped with the expand toggle and shows the full text after expand', () => {
    const { app } = loadApp();
    const task = makeTask([
      { kind: 'task.progress', ts: '2026-10-18T10:01:00.000Z', payload: { step: LONG_STEP } },
    ]);
    const block = app.workBlock(task as never, { tasks: [task] } as never) as MockEl;
    assert.ok(block, 'workBlock returned null');

    // Collapsed: the toggle button exists, the step span carries the clamp
    // class, and the full text is still in the DOM (CSS-hidden, not absent).
    const toggles = findByClass(block, 'work-line-meta-toggle');
    assert.equal(toggles.length, 1, 'exactly one expand toggle for one long step');
    const toggle = toggles[0];
    assert.equal(toggle.attrs['aria-expanded'], 'false', 'starts collapsed');
    assert.equal(toggle.attrs['aria-label'], 'Expand step detail', 'expand aria-label');
    const clampSpans = findByClass(block, 'clamp1');
    assert.equal(clampSpans.length, 1, 'the step span is clamped while collapsed');
    assert.ok(textOf(block).includes(LONG_STEP), 'the full step text renders (collapsed form)');
    assert.ok(app.state.expandedSteps.size === 0, 'no fold key recorded while collapsed');

    // Expand: the toggle flips the clamp off via the shared fold key. The
    // aria-label is a render-time attribute — the existing workLineMeta
    // toggle flips only aria-expanded + the class, so the label stays put.
    (toggle.listeners.click || [])[0]?.();
    assert.equal(toggle.attrs['aria-expanded'], 'true', 'aria-expanded flips on tap');
    assert.equal(findByClass(block, 'clamp1').length, 0, 'the clamp class is gone when expanded');
    assert.ok(
      app.state.expandedSteps.has('vi-step01:p0'),
      'the fold key "<task_id>:p<idx>" lands in state.expandedSteps'
    );
    assert.ok(textOf(block).includes(LONG_STEP), 'the full step text still renders expanded');
  });

  it('(b) a short step renders byte-identical: no toggle, no clamp', () => {
    const { app } = loadApp();
    const task = makeTask([
      { kind: 'task.progress', ts: '2026-10-18T10:01:00.000Z', payload: { step: SHORT_STEP } },
    ]);
    const block = app.workBlock(task as never, { tasks: [task] } as never) as MockEl;
    assert.ok(block, 'workBlock returned null');
    assert.equal(findByClass(block, 'work-line-meta-toggle').length, 0, 'no toggle for a short step');
    assert.equal(findByClass(block, 'clamp1').length, 0, 'no clamp class for a short step');
    const line = findByClass(block, 'work-line-text')[0];
    assert.ok(line, 'the work-line-text span renders');
    const textChildren = line.children.filter(
      (c) => (c as { nodeType?: number }).nodeType === 3 && textOf(c) === SHORT_STEP
    );
    assert.equal(textChildren.length, 1, 'the step renders as the bare text node, as before');
    assert.ok(app.state.expandedSteps.size === 0, 'no fold key for a short step');
  });

  it('(c) a long step starting with "Verifying" still yields the phase word', () => {
    const { app } = loadApp();
    const task = makeTask([
      { kind: 'task.progress', ts: '2026-10-18T10:01:00.000Z', payload: { step: LONG_STEP } },
    ]);
    const step = app.latestProgressStep(task as never);
    assert.equal(step, LONG_STEP, 'latestProgressStep returns the full step text');
    assert.equal(app.phaseFromStep(step), 'Verifying', 'phaseFromStep reads the leading phase word');
  });
});
