/**
 * WP-L readable triggers (2026-11-06) — every machine turn shows WHAT IT IS
 * in plain language, and the feedback affordance is UNIVERSAL:
 *
 *   - the conversation-detail entry carries `trigger` (the newest system
 *     task.received payload's summary; routes.ts, next to `system_turn`);
 *   - the request area of a system turn renders the trigger (fallback
 *     SYSTEM_TURN_LABEL) — never the machine prompt;
 *   - the said-line (and with it the 👍/👎 affordance, grounded via
 *     feedback_about) renders for EVERY rendered turn — the audited
 *     suppression classes each get a present-case here.
 *
 * Server cases drive the REAL router over a REAL ledger (system-turn.test.ts
 * fixture); client cases load the REAL app.js in the whole-app vm harness
 * (glance-status / worklog-steps pattern). The app.js asset is read through
 * the TRIGGER_TURNS_APP_JS override so the can-fail proofs run against a
 * mutated COPY, never the served file.
 *
 * Known NON-affordance classes (kept guards, listed in WP-L-REPORT.md):
 * turns filtered server-side (housekeeping cards, the too_short class) are
 * never rendered, hence offer no affordance — a render-existence fact, not a
 * feedback gate.
 */

import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTask,
  listEvents,
  openLedger,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

// Session tokens are JWTs — pin the signing secret (no PA_HOME at import).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-trigger-turns';

const TENANT = 't-515151';
const TOPIC = '-1001234567890_2002';
const NOW = new Date('2026-11-06T12:00:00.000Z');
const TRIGGER = 'Automatic follow-up - verify the scroll fix';

type Row = Record<string, unknown>;

// --- server fixture (system-turn.test.ts pattern) -------------------------

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-trigger-turns-'));
  const prevHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { '2002': { name: 'Errands' } } }),
    'utf8'
  );
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
  };
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    now: () => NOW,
  };
  const tenant = upsertTenant(db, {
    telegramUserId: 515151,
    telegramChatId: -1001234567890,
    displayName: 'Op',
  });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    dir,
    db,
    deps,
    handle: createRouter(deps),
    auth: `Bearer ${token}`,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      if (prevHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function req(
  fx: Fixture,
  method: string,
  path: string,
  body?: unknown,
  auth: string | null = fx.auth
): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth !== null) headers['authorization'] = auth;
  let buf = Buffer.alloc(0);
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    buf = Buffer.from(JSON.stringify(body), 'utf8');
  }
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: buf };
}

async function detail(fx: Fixture, conversationId: string): Promise<Row> {
  const res = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${conversationId}`));
  assert.equal(res.status, 200);
  return (res.body as { conversation: Row }).conversation;
}

const taskEntries = (conv: Row): Row[] => conv['tasks'] as Row[];

/** A system turn EXACTLY as the landed writer leaves it: origin:"system" and
 *  the sanitized one-line `trigger` on the task.received payload. */
function systemTask(fx: Fixture, conversationId: string, text: string, trigger?: string): string {
  const task = createTask(fx.db, TENANT, { source: 'text', requestText: text, conversationId });
  const received = listEvents(fx.db, TENANT, task.task_id).find((e) => e.kind === 'task.received');
  assert.ok(received, 'task.received event missing on a freshly created task');
  const payload = JSON.parse(received.payload_json) as Record<string, unknown>;
  payload['origin'] = 'system';
  if (trigger !== undefined) payload['trigger'] = trigger;
  fx.db
    .prepare('UPDATE events SET payload_json = ? WHERE event_id = ?')
    .run(JSON.stringify(payload), received.event_id);
  return task.task_id;
}

// --- client harness (glance-status / worklog-steps pattern) ---------------

interface MockEl {
  tagName: string;
  nodeType: number;
  className: string;
  attrs: Record<string, string>;
  children: unknown[];
  listeners: Record<string, Array<(e?: unknown) => void>>;
  style: Record<string, string>;
  dataset: Record<string, string>;
  hidden: boolean;
  setAttribute: (k: string, v: string) => void;
  setAttributeNS: (ns: string, k: string, v: string) => void;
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
    listeners: {},
    style: {},
    dataset: {},
    hidden: false,
    setAttribute: (k, v) => {
      el.attrs[k] = String(v);
    },
    setAttributeNS: (_ns: string, k: string, v: string) => {
      el.attrs[k] = String(v);
    },
    addEventListener: (t, fn) => {
      (el.listeners[t] ||= []).push(fn);
    },
    append: (...kids: unknown[]) => {
      el.children.push(...kids);
    },
    replaceChildren: (...kids: unknown[]) => {
      el.children.length = 0;
      el.children.push(...kids);
    },
  };
  return el;
}

function textOf(node: unknown): string {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  const n = node as { nodeType?: number; textContent?: string; children?: unknown[] };
  if (n.nodeType === 3) return n.textContent ?? '';
  if (Array.isArray(n.children)) return n.children.map(textOf).join('');
  return '';
}

function findByClass(node: unknown, cls: string): MockEl[] {
  const out: MockEl[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    const n = v as MockEl;
    if (!n || typeof n !== 'object' || !Array.isArray((n as MockEl).children)) return;
    // h() puts `class` through setAttribute — read both carriers.
    const own = String((n as MockEl).className || (n.attrs && n.attrs['class']) || '');
    if (own.split(/\s+/).includes(cls)) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(node);
  return out;
}

interface ClientVm {
  renderTurnContent: (task: Row, conv: Row | undefined, newestAnswered: boolean, opts?: { hideQuestion?: boolean }) => unknown[];
  turnRequestLabel: (task: Row) => string;
  conversationSignature: (conv: Row) => string;
  SYSTEM_TURN_LABEL: string;
}

function loadClientApp(): ClientVm {
  const srcPath = process.env.TRIGGER_TURNS_APP_JS || join(PKG_ROOT, 'public', 'app.js');
  const src = readFileSync(srcPath, 'utf8');
  const stripped = src.replace(/\nboot\(\);\s*$/, '\n');
  // index.html loads answer-shapes.js BEFORE app.js (its globals — answerTier,
  // splitAnswerBlocks, classifyBlock — are plain function declarations this
  // factory scope must provide, or answerRegionParts dies on first call).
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
    shapes + '\n' + stripped + "\n; return { renderTurnContent, turnRequestLabel, conversationSignature, SYSTEM_TURN_LABEL };"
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
    },
    { addEventListener: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) },
    new Map<string, string>([['vi.session_token', 'sess-tok']]),
    { userAgent: 'test' },
    { pushState: () => {}, replaceState: () => {} },
    { pathname: '/', search: '', hash: '', href: 'http://localhost/' },
    () => Promise.resolve({ status: 200, ok: true, headers: { get: () => null }, json: () => Promise.resolve({}) }),
    () => ({}),
    class {},
    class {},
    { requestPermission: () => Promise.resolve('denied') },
    URL,
    (fn: () => void) => fn(),
  ) as ClientVm;
}

const CONV: Row = {
  conversation_id: 'vi-conv0000001',
  state: 'done',
  tasks: [],
};

/** Every audited suppression class gets a PRESENT-case here: the said-line
 *  renders, and with it the feedback affordance. */
const AFFORDANCE_CLASSES: Array<[string, Row]> = [
  ['system turn with a trigger', {
    task_id: 'vi-sys00000001', source: 'text', state: 'done', system_turn: true,
    request_text: 'Condition-gated resume [cr-1a2b3c4d]: run checks',
    trigger: TRIGGER, result_summary: 'Done — the fix is verified.',
  }],
  ['system turn without a trigger (SYSTEM_TURN_LABEL fallback)', {
    task_id: 'vi-sys00000002', source: 'text', state: 'done', system_turn: true,
    request_text: 'Condition-gated resume [cr-1a2b3c4d]: run checks',
    result_summary: 'Done.',
  }],
  ['glance-completed turn', {
    task_id: 'vi-glance000001', source: 'text', state: 'done',
    request_text: 'Is the export done?', result_summary: 'Yes.',
    events: [{ kind: 'task.completed', payload: { glance: true } }],
  }],
  ['batch member (turn_requests)', {
    task_id: 'vi-batch0000001', source: 'text', state: 'done',
    request_text: 'second ask', result_summary: 'Done.',
    turn_requests: [
      { task_id: 'vi-batch000000a', source: 'text', state: 'done', request_text: 'first ask' },
      { task_id: 'vi-batch000000b', source: 'text', state: 'done', request_text: 'second ask' },
    ],
  }],
  ['feedback_about turn (an operator reply)', {
    task_id: 'vi-feed0000001', source: 'text', state: 'done',
    request_text: 'Make the summary shorter next time', result_summary: 'Understood.',
  }],
  ['skill card', {
    task_id: 'vi-skill0000001', source: 'skill', state: 'done',
    request_text: 'Daily brief', result_summary: 'Brief delivered.',
    events: [{ kind: 'task.received', payload: { skill: 'daily-mail-brief' } }],
  }],
  ['failed turn', {
    task_id: 'vi-fail00000001', source: 'text', state: 'failed',
    request_text: 'Do the thing',
  }],
  ['cancelled turn', {
    task_id: 'vi-cancel000001', source: 'text', state: 'cancelled',
    request_text: 'Do the other thing',
  }],
];

after(() => {
  delete process.env.TRIGGER_TURNS_APP_JS;
});

// --- server cases ----------------------------------------------------------

describe('WP-L readable triggers - conversation detail (2026-11-06)', () => {
  it('TT1: the detail entry carries the newest system payload trigger; operator turns carry none', async () => {
    const fx = makeFixture();
    try {
      const root = createTask(fx.db, TENANT, { source: 'text', requestText: 'Fix the scroll bug' });
      const convId = root.task_id;
      const sysId = systemTask(fx, convId, 'Condition-gated resume [cr-1a2b3c4d]: run python checks', TRIGGER);

      const conv = await detail(fx, convId);
      const byId = new Map(taskEntries(conv).map((t) => [String(t['task_id']), t]));
      assert.equal(byId.get(sysId)?.['system_turn'], true);
      assert.equal(byId.get(sysId)?.['trigger'], TRIGGER, 'the system entry carries the trigger');
      const rootEntry = byId.get(convId) as Row;
      assert.notEqual(rootEntry['system_turn'], true);
      assert.equal(rootEntry['trigger'], undefined, 'an operator entry carries no trigger');
    } finally {
      fx.cleanup();
    }
  });

  it('TT2: a pre-WP-L system turn (no trigger on the payload) exposes no trigger field', async () => {
    const fx = makeFixture();
    try {
      const root = createTask(fx.db, TENANT, { source: 'text', requestText: 'Fix the scroll bug' });
      const sysId = systemTask(fx, root.task_id, 'Condition-gated resume [cr-1a2b3c4d]: run python checks');
      const conv = await detail(fx, root.task_id);
      const entry = taskEntries(conv).find((t) => t['task_id'] === sysId) as Row;
      assert.equal(entry['system_turn'], true);
      assert.equal(entry['trigger'], undefined, 'no trigger key must be minted for a producer that passed none');
    } finally {
      fx.cleanup();
    }
  });

  it('TT3: a retried system turn reads the NEWEST received payload trigger', async () => {
    const fx = makeFixture();
    try {
      const root = createTask(fx.db, TENANT, { source: 'text', requestText: 'Fix the scroll bug' });
      const sysId = systemTask(fx, root.task_id, 'Condition-gated resume [cr-1a2b3c4d]: run python checks', 'first trigger');
      // A retry REPLACES a failed turn (createTask's retry path refuses a
      // non-failed source), so the first system turn fails first.
      transitionTask(fx.db, TENANT, sysId, 'failed', {
        eventKind: 'task.failed',
        eventPayload: { reason: 'worker crashed' },
      });
      // A retry of a system turn propagates origin (D1); its own received
      // event carries the NEW trigger — the newest one must win.
      const retry = createTask(fx.db, TENANT, {
        source: 'text', requestText: 'Condition-gated resume [cr-1a2b3c4d]: run python checks',
        conversationId: root.task_id, retryOf: sysId,
      });
      const received = listEvents(fx.db, TENANT, retry.task_id).find((e) => e.kind === 'task.received');
      assert.ok(received);
      const payload = JSON.parse(received.payload_json) as Record<string, unknown>;
      payload['origin'] = 'system';
      payload['retry_of'] = sysId;
      payload['trigger'] = 'second trigger';
      fx.db.prepare('UPDATE events SET payload_json = ? WHERE event_id = ?')
        .run(JSON.stringify(payload), received.event_id);

      const conv = await detail(fx, root.task_id);
      const entry = taskEntries(conv).find((t) => t['task_id'] === retry.task_id) as Row;
      assert.equal(entry['trigger'], 'second trigger');
    } finally {
      fx.cleanup();
    }
  });
});

// --- client cases ----------------------------------------------------------

describe('WP-L readable triggers + universal feedback - PWA renderer (2026-11-06)', () => {
  it('TT4: turnRequestLabel - trigger, SYSTEM_TURN_LABEL fallback, operator text unchanged', () => {
    const app = loadClientApp();
    assert.equal(
      app.turnRequestLabel({ system_turn: true, trigger: TRIGGER, request_text: 'machine prompt' }),
      TRIGGER,
      'the trigger shows, never the machine prompt'
    );
    assert.equal(
      app.turnRequestLabel({ system_turn: true, trigger: '  ', request_text: 'machine prompt' }),
      app.SYSTEM_TURN_LABEL,
      'a blank/absent trigger falls back to the shared label'
    );
    assert.equal(
      app.turnRequestLabel({ system_turn: true, request_text: 'machine prompt' }),
      app.SYSTEM_TURN_LABEL
    );
    assert.equal(
      app.turnRequestLabel({ request_text: 'my own words' }),
      'my own words',
      'operator turns are unchanged'
    );
  });

  it('TT5: a system turn renders the said-line with the trigger and the feedback affordance', () => {
    const app = loadClientApp();
    const nodes = app.renderTurnContent({
      task_id: 'vi-sys00000003', source: 'text', state: 'done', system_turn: true,
      request_text: 'Condition-gated resume [cr-1a2b3c4d]: run python checks',
      trigger: TRIGGER, result_summary: 'Done.',
    }, CONV, true, { hideQuestion: true });
    const said = findByClass(nodes, 'turn-said');
    assert.equal(said.length, 1, 'the said-line renders for a system turn');
    const saidText = textOf(said[0]);
    assert.ok(saidText.includes(TRIGGER), 'the trigger text shows');
    assert.ok(!saidText.includes('Condition-gated resume'), 'the machine prompt never renders');
    assert.equal(findByClass(nodes, 'turn-fb').length, 1, 'the feedback affordance is present');
    assert.equal(findByClass(nodes, 'turn-exact').length, 0, 'no exact-words affordance on machine text');
  });

  it('TT6: every audited suppression class renders a said-line with a feedback affordance', () => {
    const app = loadClientApp();
    for (const [label, task] of AFFORDANCE_CLASSES) {
      const nodes = app.renderTurnContent(task, CONV, true, { hideQuestion: !!task.system_turn });
      const said = findByClass(nodes, 'turn-said');
      const expectedSaid = Array.isArray(task.turn_requests) && task.turn_requests.length >= 2 ? 2 : 1;
      assert.equal(said.length, expectedSaid, `${label}: the said-line renders`);
      assert.equal(findByClass(nodes, 'turn-fb').length + findByClass(nodes, 'icon-btn').length >= 1,
        true, `${label}: the feedback affordance is present`);
      if (task.system_turn) {
        assert.ok(!textOf(said[0]).includes('Condition-gated resume'), `${label}: no machine prompt`);
      }
    }
  });

  it('TT7: batch members each carry their own said-line + affordance', () => {
    const app = loadClientApp();
    const nodes = app.renderTurnContent({
      task_id: 'vi-batch0000002', source: 'text', state: 'done',
      turn_requests: [
        { task_id: 'vi-batch000000a', source: 'text', state: 'done', request_text: 'first ask' },
        { task_id: 'vi-batch000000b', source: 'text', state: 'done', request_text: 'second ask' },
      ],
    }, CONV, true, {});
    const said = findByClass(nodes, 'turn-said');
    assert.equal(said.length, 2, 'each batch member gets a said-line');
    assert.equal(findByClass(nodes, 'turn-fb').length, 2, 'each carries the affordance');
  });

  it('TT8: the conversation signature fingerprints the trigger', () => {
    const app = loadClientApp();
    const base = { task_id: 'vi-sig000000001', state: 'done', updated_at: '2026-11-06T12:00:00Z', request_text: 'x' };
    const without = app.conversationSignature({ ...CONV, tasks: [{ ...base }] });
    const withTrigger = app.conversationSignature({ ...CONV, tasks: [{ ...base, trigger: TRIGGER }] });
    assert.notEqual(without, withTrigger, 'a trigger landing between polls must re-render');
  });
});
