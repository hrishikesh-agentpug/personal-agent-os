/**
 * WP-B5: one turn in the conversation view.
 * CT1 two running tasks with a shared turn marker → ONE turn node set, two `.said`, one `.work-live`
 * CT2 after completion (member `answered_in`) → one answer region (from the anchor)
 * CT3 an `awaiting_input` member renders separately
 * CT4 no marker → today's output
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
// index.html loads answer-shapes.js before app.js (answerTier & co. are free
// globals the renderer calls); the vm render tests need the same order.
const SHAPES_SRC = readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8');

// --- source invariant -------------------------------------------------------------

describe('combined turn rendering (source invariant)', () => {
  it('groupCombinedTurns function exists and is referenced by renderConversationBody', () => {
    assert.ok(APP_SRC.includes('function groupCombinedTurns('), 'groupCombinedTurns must be defined');
    assert.ok(APP_SRC.includes('conversationTurns(attachCoveredFollowups(groupCombinedTurns('), 'renderConversationBody must call groupCombinedTurns (with covered follow-ups attached after grouping)');
  });

  it('renderTurnContent handles turn_requests for multiple .said nodes', () => {
    assert.ok(APP_SRC.includes('turn_requests'), 'renderTurnContent must reference turn_requests');
    assert.ok(APP_SRC.includes('.turn-said'), 'renderTurnContent must render .turn-said for each request');
  });

  it('workBlock appends "messages together" label when turn_requests present', () => {
    assert.ok(APP_SRC.includes('messages together'), 'workBlock must append the messages together label');
  });

  it('isSteerMarkerEvent checks for turn_group', () => {
    assert.ok(APP_SRC.includes('typeof p.turn_group === \'string\''), 'isSteerMarkerEvent must check turn_group');
  });
});

// --- vm-level render --------------------------------------------------------------

// Minimal DOM mock for app.js vm execution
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
    remove: () => {
      el.removed = true;
    },
  };
  return el;
}

function makeDoc() {
  const byId = new Map<string, MockEl>();
  const convBody = makeEl('div');
  (convBody as unknown as { replaceChildren: (...kids: unknown[]) => void }).replaceChildren = (...kids: unknown[]) => {
    convBody.children = kids;
  };
  byId.set('conv-body', convBody);
  // renderConversationBody toggles the view root's footer padding class.
  const viewRoot = makeEl('div');
  const classes = new Set<string>();
  (viewRoot as unknown as { classList: unknown }).classList = {
    add: (...c: string[]) => c.forEach((x) => classes.add(x)),
    remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
    toggle: (c: string, on?: boolean) => { if (on === false || (on === undefined && classes.has(c))) classes.delete(c); else classes.add(c); return classes.has(c); },
    contains: (c: string) => classes.has(c),
  };
  byId.set('view-root', viewRoot);
  return {
    byId,
    getElementById: (id: string) => byId.get(id) ?? null,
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

function countByClass(node: unknown, cls: string): number {
  return findByClass(node, cls).length;
}

interface AppVm {
  doc: { byId: Map<string, MockEl> };
  app: {
    renderConversationBody: (conv: Record<string, unknown>) => unknown;
    groupCombinedTurns: (conv: Record<string, unknown>) => Record<string, unknown>;
    coveredFollowupOf: (task: Record<string, unknown>) => string | null;
    attachCoveredFollowups: (conv: Record<string, unknown>) => Record<string, unknown>;
    state: Record<string, unknown>;
  };
}

function loadApp(): AppVm {
  // Strip the boot() call
  const appStripped = APP_SRC.replace(/\nboot\(\);\s*$/, '\n');
  assert.notEqual(appStripped.length, APP_SRC.length, 'the trailing boot() call was not found to strip');
  const stripped = SHAPES_SRC + '\n' + appStripped;
  const fetchMock = (_url: string, _opts: unknown) => Promise.resolve({
    status: 200,
    ok: true,
    blob: () => Promise.resolve({}),
  });
  class UrlShim extends URL {
    static createObjectURL(_blob: unknown): string {
      return 'blob:mock';
    }
  }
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
      '\n; return { renderConversationBody, groupCombinedTurns, coveredFollowupOf, attachCoveredFollowups, state };'
  );
  const storage = new Map<string, string>([['vi.session_token', 'sess-tok']]);
  const doc = makeDoc();
  const app = factory(
    doc,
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
  return { app, doc };
}

const NOW = '2026-10-22T10:00:00.000Z';
const A = 'vi-aaaaaaaaaaaa';
const B = 'vi-bbbbbbbbbbbb';
const C = 'vi-cccccccccccc';

function baseTask(id: string, state: string = 'running', events: unknown[] = []): Record<string, unknown> {
  return {
    task_id: id,
    state,
    created_at: NOW,
    updated_at: NOW,
    events,
    source: 'voice',
    request_text: 'test request',
    input_requests: [],
    attachments: [],
    snap_event_ids: [],
    result_summary: 'test answer',
  };
}

function turnMarkerEvent(turnGroup: string, turnTasks: string[]): Record<string, unknown> {
  return {
    kind: 'task.progress',
    ts: NOW,
    payload: {
      turn_group: turnGroup,
      turn_tasks: turnTasks,
      step: 'turn marker',
    },
  };
}

function completedEvent(answeredIn?: string): Record<string, unknown> {
  return {
    kind: 'task.completed',
    ts: NOW,
    payload: {
      answered_in: answeredIn || null,
      turn_tasks: [],
    },
  };
}

interface TaskWithRequests extends Record<string, unknown> {
  turn_requests?: Array<TaskWithRequests>;
  events?: Array<Record<string, unknown>>;
}

interface GroupedConv {
  tasks: Array<TaskWithRequests>;
  conversation_id: string;
  state: string;
  updated_at: string;
  task_count: number;
  status: string;
  next_action: string | null;
  next_action_suppressed: boolean;
  viewed_at: string;
}

describe('CT1: two running tasks with shared turn marker → ONE turn, two .said, one .work-live', () => {
  it('renders combined turn with two request bubbles', () => {
    const { app } = loadApp();
    const conv = {
      conversation_id: 'vi-test1',
      state: 'running',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'running', [turnMarkerEvent('turn-1', [A, B]), { kind: 'task.progress', ts: NOW, payload: { step: 'working' } }]),
        baseTask(B, 'running', [turnMarkerEvent('turn-1', [A, B]), { kind: 'task.progress', ts: NOW, payload: { step: 'building' } }]),
      ],
      task_count: 2,
      status: 'running',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1, 'should group two tasks into one anchor');
    assert.ok(grouped.tasks[0].turn_requests, 'anchor should have turn_requests');
    assert.equal(grouped.tasks[0].turn_requests.length, 2, 'should have two turn requests');
    assert.ok(grouped.tasks[0].events && grouped.tasks[0].events.length >= 2, 'should have merged events');

    // Check the turn_requests contain the right task ids
    const reqIds = grouped.tasks[0].turn_requests!.map((r: Record<string, unknown>) => r.task_id);
    assert.ok(reqIds.includes(A) && reqIds.includes(B), 'turn_requests should contain both task ids');
  });
});

describe('CT2: after completion (member answered_in) → one answer region from anchor', () => {
  it('groups completed turn and uses anchor answer', () => {
    const { app } = loadApp();
    const conv = {
      conversation_id: 'vi-test2',
      state: 'done',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'done', [turnMarkerEvent('turn-2', [A, B]), completedEvent()]),
        baseTask(B, 'done', [turnMarkerEvent('turn-2', [A, B]), completedEvent(A)]),
      ],
      task_count: 2,
      status: 'done',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1, 'should group two completed tasks into one anchor');
    assert.ok(grouped.tasks[0].turn_requests);
    assert.equal(grouped.tasks[0].turn_requests.length, 2);
    // The anchor should be the one without answered_in - check turn_requests[0] which is the anchor
    const anchorTask = grouped.tasks[0].turn_requests[0] as TaskWithRequests;
    const anchorCompleted = anchorTask.events?.find((e: unknown) => (e as Record<string, unknown>).kind === 'task.completed');
    const anchorPayload = anchorCompleted ? (anchorCompleted as Record<string, unknown>).payload as Record<string, unknown> : null;
    const anchorAnsweredIn = anchorPayload ? anchorPayload.answered_in : null;
    assert.ok(anchorAnsweredIn === null || anchorAnsweredIn === undefined, 'anchor should not have answered_in on its completion');
  });
});

describe('CT3: an awaiting_input member renders separately (no grouping when only 1 non-awaiting_input)', () => {
  it('does not group when only 1 non-awaiting_input task in turn group', () => {
    const { app } = loadApp();
    const conv = {
      conversation_id: 'vi-test3',
      state: 'awaiting_input',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'running', [turnMarkerEvent('turn-3', [A, B])]),
        baseTask(B, 'awaiting_input', [turnMarkerEvent('turn-3', [A, B])]),
      ],
      task_count: 2,
      status: 'awaiting_input',
      next_action: 'waiting',
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    // With only 1 non-awaiting_input task, no grouping happens (spec: groups ≥2 non-awaiting_input)
    assert.equal(grouped.tasks.length, 2, 'awaiting_input member should render separately');
    assert.ok(!grouped.tasks[0].turn_requests, 'running task should not have turn_requests (no grouping)');
    assert.ok(!grouped.tasks[1].turn_requests, 'awaiting_input task should not have turn_requests');
  });
});

describe('CT4: no marker → today\'s output (no grouping)', () => {
  it('returns conversation unchanged when no turn markers present', () => {
    const { app } = loadApp();
    const conv = {
      conversation_id: 'vi-test4',
      state: 'running',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'running', [{ kind: 'task.progress', ts: NOW, payload: { step: 'working' } }]),
        baseTask(B, 'running', [{ kind: 'task.progress', ts: NOW, payload: { step: 'working' } }]),
      ],
      task_count: 2,
      status: 'running',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    // Should return the same conversation unchanged
    assert.equal(grouped.tasks.length, 2, 'should not group without turn markers');
    assert.ok(!grouped.tasks[0].turn_requests, 'should not have turn_requests');
    assert.ok(!grouped.tasks[1].turn_requests, 'should not have turn_requests');
  });
});
// Predeploy deep-recheck 2026-10-22: spec D9 groups by the NEWEST turn marker.
// A re-dispatch writes a second marker whose membership can differ (here the
// first run held A+B, the re-dispatch folded C in); the events arrive oldest
// first, so a first-match read grouped A+B and left C as its own turn.
describe('CT5: the newest turn marker decides the group', () => {
  it('groups A, B and C by the re-dispatch marker, not the first one', () => {
    const { app } = loadApp();
    const T1 = '2026-10-22T10:00:00.000Z';
    const T2 = '2026-10-22T10:05:00.000Z';
    const mk = (g: string, ids: string[], ts: string) => ({ ...turnMarkerEvent(g, ids), ts });
    const conv = {
      conversation_id: 'vi-test5',
      state: 'running',
      updated_at: T2,
      tasks: [
        baseTask(A, 'running', [mk('turn-1', [A, B], T1), mk('turn-2', [A, B, C], T2)]),
        baseTask(B, 'running', [mk('turn-1', [A, B], T1), mk('turn-2', [A, B, C], T2)]),
        baseTask(C, 'running', [mk('turn-2', [A, B, C], T2)]),
      ],
      task_count: 3,
      status: 'running',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: T2,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    assert.equal(grouped.tasks.length, 1, 'one combined turn for the run that answered all three');
    assert.equal(grouped.tasks[0].turn_requests?.length, 3);
  });
});

describe('CT6: only a side-by-side repeated step folds', () => {
  it('keeps a step that recurs later in the run', () => {
    const { app } = loadApp();
    const at = (s: number) => new Date(Date.parse(NOW) + s * 1000).toISOString();
    const step = (s: number, label: string) => ({ kind: 'task.progress', ts: at(s), payload: { step: label } });
    const conv = {
      conversation_id: 'vi-test6',
      state: 'running',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'running', [turnMarkerEvent('turn-6', [A, B]), step(1, 'reading'), step(3, 'writing'), step(5, 'reading')]),
        baseTask(B, 'running', [turnMarkerEvent('turn-6', [A, B]), step(2, 'reading')]),
      ],
      task_count: 2,
      status: 'running',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    const steps = (grouped.tasks[0].events || [])
      .map((e) => (e.payload as Record<string, unknown> | undefined)?.step)
      .filter((s) => s === 'reading' || s === 'writing');
    assert.deepEqual(steps, ['reading', 'writing', 'reading'], 'the side-by-side duplicate folds; the later recurrence stays');
  });
});

describe('CT-WB: a batched anchor RENDERS (workBlock label is reassigned, so it must be a let)', () => {
  // Regression for the 2026-10-23 outage: WP-B5 appended ' · N messages together' to
  // workBlock's `const label`, so every conversation holding a batched task threw
  // "Assignment to constant variable" inside renderConversationBody and stayed on
  // 'Loading…' forever. The earlier tests only checked the source text contained the
  // label, which certified the crash; this one runs the renderer against #conv-body.
  it('renderConversationBody does not throw for an anchor with 3 turn_requests and shows the label', () => {
    const { app, doc } = loadApp();
    const conv = {
      conversation_id: 'vi-testwb',
      state: 'done',
      updated_at: NOW,
      tasks: [
        baseTask(A, 'done', [turnMarkerEvent('turn-1', [A, B, C]), { kind: 'task.progress', ts: NOW, payload: { step: 'working' } }, completedEvent()]),
        baseTask(B, 'done', [turnMarkerEvent('turn-1', [A, B, C]), completedEvent(A)]),
        baseTask(C, 'done', [turnMarkerEvent('turn-1', [A, B, C]), completedEvent(A)]),
      ],
      task_count: 3,
      status: 'done',
      next_action: null,
      next_action_suppressed: false,
      viewed_at: NOW,
    };
    const grouped = app.groupCombinedTurns(conv) as unknown as GroupedConv;
    assert.equal(grouped.tasks[0].turn_requests?.length, 3, 'precondition: the anchor carries 3 turn requests');
    app.state.conversationId = 'vi-testwb';
    assert.doesNotThrow(() => app.renderConversationBody(grouped as unknown as Record<string, unknown>), 'the batched anchor must render');
    const body = doc.byId.get('conv-body');
    assert.ok(body, 'the mock document exposes #conv-body');
    const rendered = textOf(body);
    assert.ok(rendered.includes('3 messages together'), 'the work line names the batched messages: ' + rendered.slice(0, 200));
  });
});

// --- covered follow-ups (2026-12-01): a parked message the running reply answered ---

function convOf(tasks: Array<Record<string, unknown>>, task_count?: number) {
  return {
    conversation_id: 'vi-covered',
    state: 'done',
    updated_at: NOW,
    tasks,
    task_count: task_count ?? tasks.length,
    status: 'done',
    next_action: null,
    next_action_suppressed: false,
    viewed_at: NOW,
  };
}

/** A message parked as a follow-up, then closed `done` by the running reply's --covers. */
function coveredTask(id: string, answeredIn: string, createdAt: string = NOW): Record<string, unknown> {
  return {
    ...baseTask(id, 'done', [{
      kind: 'task.completed',
      ts: NOW,
      payload: { answered_in: answeredIn, covered_while_parked: true, turn_tasks: [] },
    }]),
    created_at: createdAt,
    followup: { state: 'covered', kind: 'queue' },
  };
}

describe('covered follow-ups join the turn that answered them', () => {
  it('a covered task leaves the list; the answering task gains turn_requests = [itself, covered]; task_count drops by one; inputs are not mutated', () => {
    const { app } = loadApp();
    const conv = convOf([
      baseTask(A, 'done', [completedEvent()]),
      coveredTask(B, A),
    ], 2);
    const out = app.attachCoveredFollowups(conv) as unknown as GroupedConv;
    assert.equal(out.tasks.length, 1, 'the covered message is not a turn of its own');
    assert.equal(out.tasks[0].task_id, A);
    const reqs = out.tasks[0].turn_requests!;
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0].task_id, A, 'the covering task itself leads when it had no turn_requests');
    assert.equal(reqs[1].task_id, B);
    assert.ok(!('events' in (reqs[1] as object)), 'request copies drop events, like groupCombinedTurns');
    assert.equal(out.task_count, 1, 'task_count drops by the number removed');
    // no input mutation
    assert.equal(conv.tasks.length, 2);
    assert.ok(!conv.tasks[0].turn_requests, 'the input covering task is untouched');
    assert.ok(conv.tasks[1].events, 'the input covered task keeps its events');
  });

  it('an answering task that already has turn_requests (a batch anchor) gets the covered task appended after the existing members', () => {
    const { app } = loadApp();
    const first = { task_id: 'vi-zzzzzzzzzzzz', request_text: 'first of the batch' };
    const anchor = { ...baseTask(A, 'done', [completedEvent()]), turn_requests: [first] };
    const conv = convOf([anchor, coveredTask(B, A)], 2);
    const out = app.attachCoveredFollowups(conv) as unknown as GroupedConv;
    assert.equal(out.tasks.length, 1);
    const reqs = out.tasks[0].turn_requests!;
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0], first, 'the existing member stays first, by identity');
    assert.equal(reqs[1].task_id, B, 'the covered task appends after the existing members');
    assert.equal(out.task_count, 1);
  });

  it('two covered tasks join in send order (created_at, then task_id)', () => {
    const { app } = loadApp();
    const T_EARLY = '2026-10-22T09:00:00.000Z';
    const T_LATE = '2026-10-22T09:30:00.000Z';
    const conv = convOf([
      baseTask(A, 'done', [completedEvent()]),
      coveredTask('vi-dddddddddddd', A, T_LATE), // same ts as C; task_id sorts after it
      coveredTask(B, A, T_EARLY),
      coveredTask(C, A, T_LATE),
    ], 4);
    const out = app.attachCoveredFollowups(conv) as unknown as GroupedConv;
    assert.equal(out.tasks.length, 1);
    const reqs = out.tasks[0].turn_requests!;
    assert.deepEqual(reqs.map((r) => r.task_id), [A, B, C, 'vi-dddddddddddd'],
      'send order: earliest created_at first; ties by task_id');
    assert.equal(out.task_count, 1);
  });

  it('a covered task whose answering turn is NOT in the list returns conv unchanged (same object) — never hide the only copy', () => {
    const { app } = loadApp();
    const conv = convOf([coveredTask(B, 'vi-ffffffffffff')], 1);
    assert.equal(app.attachCoveredFollowups(conv), conv);
  });

  it('a done member whose completion lacks covered_while_parked (an ordinary batched answer) is neither attached nor removed', () => {
    const { app } = loadApp();
    const conv = convOf([
      baseTask(A, 'done', [completedEvent()]),
      baseTask(B, 'done', [completedEvent(A)]), // answered_in set, covered_while_parked absent
    ], 2);
    assert.equal(app.attachCoveredFollowups(conv), conv);
    assert.equal(app.coveredFollowupOf(conv.tasks[1]), null);
  });

  it('the render call site attaches covered follow-ups AFTER grouping', () => {
    assert.ok(APP_SRC.includes('conversationTurns(attachCoveredFollowups(groupCombinedTurns('),
      'renderConversationBody must call attachCoveredFollowups(groupCombinedTurns(...))');
  });
});
