/**
 * Run heartbeat PWA line (2026-12-04): drives the real app.js workBlock
 * (the progress-step-display.test.ts harness).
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
    noteHeartbeats: (conv: Record<string, unknown>) => void;
    heartbeatText: (ms: number, now: number) => { stale: boolean; text: string };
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
      '\n; return { workBlock, latestProgressStep, phaseFromStep, state, noteHeartbeats, heartbeatText };'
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

const at = (secondsAgo: number): string => new Date(Date.now() - secondsAgo * 1000).toISOString();
const progress = (step: string, secondsAgo: number, id: number) =>
  ({ event_id: id, kind: 'task.progress', ts: at(secondsAgo), payload: { step } });
const task = (over: Record<string, unknown> = {}) => ({
  task_id: 'vi-0123456789ab', state: 'running', created_at: at(900), updated_at: at(900),
  events: [progress('Building the thing', 600, 1), progress('Still working \u2014 x has been on this turn', 10, 2)],
  ...over,
});

describe('run heartbeat line and legacy rows', () => {
  it('hides the old engine rows from the work log and the latest step', () => {
    const { app } = loadApp();
    const shown = textOf(app.workBlock(task(), {}));
    assert.match(shown, /Building the thing/);
    assert.doesNotMatch(shown, /Still working/);
    assert.match(shown, /1 update(?!s)/);
    assert.equal(app.latestProgressStep(task()), 'Building the thing');
  });

  it('a running turn shows one line from the newest of heartbeat and event stamps', () => {
    const { app } = loadApp();
    const lines = findByClass(app.workBlock(task({ last_heartbeat_at: at(40) }), {}), 'run-heartbeat');
    assert.equal(lines.length, 1);
    assert.match(textOf(lines[0]), /^Last heartbeat \u00b7 4\ds ago$/);
  });

  it('goes stale after 5 minutes', () => {
    const { app } = loadApp();
    const lines = findByClass(app.workBlock(task({ last_heartbeat_at: at(425) }), {}), 'run-heartbeat');
    assert.equal(textOf(lines[0]), 'Last heartbeat \u00b7 7 min ago \u2014 no signal');
    assert.equal(findByClass(app.workBlock(task({ last_heartbeat_at: at(425) }), {}), 'run-heartbeat-stale').length, 1);
  });

  it('is absent once the turn is not running', () => {
    const { app } = loadApp();
    for (const state of ['done', 'failed', 'awaiting_input']) {
      assert.equal(findByClass(app.workBlock(task({ state }), {}), 'run-heartbeat').length, 0, state);
    }
  });
});
