/**
 * The unified System surface's client leg (2026-10-29): the one topbar
 * control, the badge, the notification diff, the deep link and the three
 * sections — sliced from public/app.js and executed in a fake-DOM sandbox
 * (the settings-ui.test.ts idiom: the real source, never a hand copy).
 *
 * Carries the CLIENT half of both can-fail proofs:
 *  - Proof 1: the badge renders exactly the attention list's length and hides
 *    at zero (the list itself is proven failures-only in system-surface.test.ts).
 *  - Proof 2: the notification diff fires on a NEW failed run and never on a
 *    healthy scan — same run kind, different outcome, different result.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, '..', '..');
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

function sliceFunction(name: string): string {
  const plain = APP_SRC.indexOf(`\nfunction ${name}(`);
  const asyncAt = APP_SRC.indexOf(`\nasync function ${name}(`);
  const at = plain !== -1 ? plain : asyncAt;
  assert.notEqual(at, -1, `function ${name} not found in public/app.js`);
  const end = APP_SRC.indexOf('\n}', at + 1);
  assert.notEqual(end, -1, `function ${name} has no closing brace`);
  return APP_SRC.slice(at + 1, end + 2);
}

function sliceConst(name: string): string {
  const match = new RegExp(`\\n(const ${name} = [\\s\\S]*?;)\\n`).exec(APP_SRC);
  assert.ok(match, `const ${name} not found in public/app.js`);
  return match[1];
}

// --- Fake DOM (settings-ui.test.ts idiom) ----------------------------------

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  appended: unknown[];
  children: unknown[];
  append: (...kids: unknown[]) => void;
  appendChild: (kid: unknown) => void;
  replaceChildren: (...kids: unknown[]) => void;
  setAttribute: (k: string, v: unknown) => void;
  listeners: Record<string, Array<(...a: unknown[]) => void>>;
  addEventListener: (type: string, fn: (...a: unknown[]) => void) => void;
  click: () => void;
  textContent: string;
  hidden: boolean;
  classList: { add: (c: string) => void };
  scrollIntoView?: (opts: unknown) => void;
}

function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  const init: unknown[] = children.flat(Infinity);
  const rec: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    // Handlers must survive: a stringified onclick is not callable.
    rec[k] = v === true ? '' : (typeof v === 'function' ? v : String(v));
  }
  const el: FakeEl = {
    tag,
    attrs: rec,
    appended: [],
    get children() { return [...init, ...this.appended]; },
    append(this: FakeEl, ...kids: unknown[]) { this.appended.push(...kids.flat(Infinity)); },
    appendChild(this: FakeEl, kid: unknown) { this.appended.push(kid); return kid as FakeEl; },
    replaceChildren(this: FakeEl, ...kids: unknown[]) {
      init.length = 0;
      this.appended.length = 0;
      this.appended.push(...kids.flat(Infinity));
    },
    setAttribute(this: FakeEl, k: string, v: unknown) { this.attrs[k] = String(v); },
    listeners: {},
    addEventListener(this: FakeEl, type: string, fn: (...a: unknown[]) => void) {
      (this.listeners[type] ??= []).push(fn);
    },
    click(this: FakeEl) { for (const fn of this.listeners['click'] ?? []) fn(); },
    textContent: '',
    hidden: false,
    classList: { add: (c: string) => { void c; } },
  };
  return el;
}

function isEl(x: unknown): x is FakeEl {
  return !!x && typeof x === 'object' && typeof (x as FakeEl).tag === 'string';
}

function walk(el: FakeEl): FakeEl[] {
  const out: FakeEl[] = [el];
  for (const c of el.children) if (isEl(c)) out.push(...walk(c));
  return out;
}

function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (isEl(node)) return node.children.map(textOf).join('');
  return '';
}

function findByClass(root: FakeEl, cls: string): FakeEl[] {
  return walk(root).filter((e) => String(e.attrs['class'] ?? '').split(' ').includes(cls));
}

const stubIcon = (name: string) => `function ${name}() { return h('i', { class: 'icon-stub' }); }`;

// ---------------------------------------------------------------------------
// The one control
// ---------------------------------------------------------------------------

describe('the one System control (topNavActions)', () => {
  function run(state: Record<string, unknown>) {
    const navs: string[] = [];
    const { topNavActions } = new Function(
      'h', 'state', 'loadKb', 'navigate', 'refreshSystemStatus', 'openCommandsSheet', 'confirmSignOut',
      'gaugeIcon', 'bookIcon', 'commandIcon', 'exitIcon', 'profileChip',
      sliceFunction('topNavActions') + '\n; return { topNavActions };',
    )(
      makeEl, state,
      () => { throw new Error('loadKb must not run in this test'); },
      (v: string) => navs.push(v),
      () => { throw new Error('refreshSystemStatus must not run in this test'); },
      () => { throw new Error('openCommandsSheet must not run in this test'); },
      () => { throw new Error('confirmSignOut must not run in this test'); },
      () => makeEl('i', null),
      () => makeEl('i', null),
      () => makeEl('i', null),
      () => makeEl('i', null),
      () => null, // profileChip: native-app-only; covered by profile-chip-ui.test.ts
    ) as { topNavActions: (n?: number, extra?: unknown[]) => FakeEl };
    return { topNavActions, navs };
  }

  it('the old gauge + gear pair is ONE System button carrying the badge; Commands and Sign out survive', () => {
    const { topNavActions } = run({ view: 'list', systemAttention: [] });
    const bar = topNavActions(0);
    const buttons = findByClass(bar, 'topbar-btn');
    const labels = buttons.map((b) => String(b.attrs['aria-label']));
    assert.equal(labels.filter((l) => l.indexOf('System') === 0).length, 1,
      'exactly one System control: ' + JSON.stringify(labels));
    assert.equal(labels.filter((l) => l === 'Settings').length, 0,
      'the gear is absorbed — settings is a section of the opened view');
    assert.equal(labels.filter((l) => l === 'Dashboard').length, 0,
      'the dashboard glyph is absorbed too');
    assert.ok(labels.includes('Commands'), 'Commands stays its own button');
    assert.ok(labels.includes('Sign out'), 'Sign out stays its own button');
    assert.ok(labels.includes('Knowledge base'), 'KB stays its own button');
  });

  it('the badge renders the attention count and hides at zero; the label names the count', () => {
    const withTwo = run({ view: 'list', systemAttention: [{ id: 'a' }, { id: 'b' }] });
    const bar2 = withTwo.topNavActions(0);
    const badge2 = findByClass(bar2, 'sys-badge');
    assert.equal(badge2.length, 1, 'exactly one badge');
    assert.equal(textOf(badge2[0]), '2');
    assert.equal(badge2[0].attrs['hidden'], undefined, 'visible when there is something to see');
    const sysBtn2 = findByClass(bar2, 'topbar-btn').find((b) => String(b.attrs['aria-label']).indexOf('System') === 0);
    assert.match(String(sysBtn2?.attrs['aria-label']), /2 need attention/);

    const withNone = run({ view: 'list', systemAttention: [] });
    const bar0 = withNone.topNavActions(0);
    const badge0 = findByClass(bar0, 'sys-badge');
    assert.equal(textOf(badge0[0]), '0');
    assert.equal(badge0[0].attrs['hidden'], '', 'hidden when nothing needs attention');
  });
});

describe('updateSystemBadge (in-place patch between renders)', () => {
  it('writes the count and hides at zero', () => {
    const badge = makeEl('span', { class: 'sys-badge', id: 'system-badge' });
    badge.textContent = 'stale';
    badge.hidden = false;
    const state = { systemAttention: [{ id: 'a' }, { id: 'b' }] };
    const { updateSystemBadge } = new Function(
      'document', 'state',
      sliceFunction('updateSystemBadge') + '\n; return { updateSystemBadge };',
    )({ getElementById: (id: string) => (id === 'system-badge' ? badge : null) }, state) as
      { updateSystemBadge: () => void };
    updateSystemBadge();
    assert.equal(badge.textContent, '2');
    assert.equal(badge.hidden, false);
    state.systemAttention = [];
    updateSystemBadge();
    assert.equal(badge.hidden, true, 'zero must hide the badge');
  });
});

// ---------------------------------------------------------------------------
// Proof 2 (client half) — the notification diff
// ---------------------------------------------------------------------------

describe('maybeNotifySystem: exception, not every run', () => {
  function run(hidden: boolean, granted: boolean) {
    const shown: Array<{ title: string; body: string; tag: string; url?: string }> = [];
    const { maybeNotifySystem } = new Function(
      'document', 'notificationsOn', 'showNotif',
      'const sysNotifSeen = new Map();\nlet sysNotifFirstScan = true;\n' +
      sliceFunction('maybeNotifySystem') + '\n; return { maybeNotifySystem };',
    )(
      { hidden },
      () => granted,
      (title: string, body: string, tag: string, url?: string) => { shown.push({ title, body, tag, url }); },
    ) as { maybeNotifySystem: (items: Array<Record<string, unknown>>) => void };
    return { maybeNotifySystem, shown };
  }

  const FAILED = [{ id: 'lane-f1', kind: 'lane-failed', title: 'Background run sweep didn’t finish', detail: 'exit 1' }];

  it('the first scan seeds silently — no backlog storm', () => {
    const { maybeNotifySystem, shown } = run(true, true);
    maybeNotifySystem(FAILED);
    assert.equal(shown.length, 0);
  });

  it('a NEW failing run raises an OS notification that points, never a turn', () => {
    const { maybeNotifySystem, shown } = run(true, true);
    maybeNotifySystem([{ id: 'lane-old', kind: 'lane-failed', title: 'old', detail: 'seen before' }]);
    assert.equal(shown.length, 0);
    maybeNotifySystem(FAILED);
    assert.equal(shown.length, 1, 'a failing infrastructure run MUST be loud');
    assert.equal(shown[0].title, 'Background run sweep didn’t finish');
    assert.equal(shown[0].tag, 'pa-sys-lane-f1');
    assert.equal(shown[0].url, './#sys=lane-f1', 'a notification is a pointer to its Activity row');
  });

  it('the same failure is not re-announced on the next tick', () => {
    const { maybeNotifySystem, shown } = run(true, true);
    maybeNotifySystem(FAILED);
    maybeNotifySystem(FAILED);
    assert.equal(shown.length, 0, 'diff-based: a seen id never re-fires');
  });

  it('an empty (all-healthy) scan never notifies; a visible page or denied permission never notifies', () => {
    for (const [hidden, granted, items] of [
      [true, true, []],
      [false, true, FAILED],
      [true, false, FAILED],
    ] as Array<[boolean, boolean, Array<Record<string, unknown>>]>) {
      const { maybeNotifySystem, shown } = run(hidden, granted);
      maybeNotifySystem(items);
      maybeNotifySystem(items);
      assert.equal(shown.length, 0, JSON.stringify({ hidden, granted, items }));
    }
  });
});

// ---------------------------------------------------------------------------
// The surface body — three sections, in order
// ---------------------------------------------------------------------------

describe('the unified surface body (renderSystemBody)', () => {
  const STATUS = {
    generated_at: 1760000000,
    threads: { running_count: 1, queued_count: 0, active_topic_count: 2, total_topic_count: 5 },
    workers: { alive_count: 3, slot_used: 1, slot_ceiling: 4 },
    system: { cpu_percent: 12, cpu_count: 8, mem_used: 1e9, mem_total: 1e10, mem_percent: 10, uptime_secs: 3600, disks: {} },
    assistant_mem_bytes: 5e6,
    pa_dir_size: { bytes: 1e6, files: 10 },
    health: { bot_alive: true, catchup_alive: false },
  };

  function bodyEl(): FakeEl {
    return makeEl('div', { id: 'system-body' });
  }

  const ATTENTION = [
    { id: 'lane-f1', kind: 'lane-failed', title: 'Background run sweep didn’t finish', detail: 'exit 1', at: '2026-10-29T11:05:00.000Z', taskId: 'vi-abc123456789' },
    { id: 'job-nightly', kind: 'job-failing', title: 'Job nightly keeps failing', detail: '3 failed attempts', at: '2026-10-29T10:00:00.000Z', taskId: null },
  ];
  const ACTIVITY = [
    { id: 'lane-f1', kind: 'lane', title: 'Background run sweep', detail: '', at: '2026-10-29T11:05:00.000Z', state: 'failed' },
  ];

  function runBody(state: Record<string, unknown>, attention = ATTENTION, activity = ACTIVITY) {
    const navs: Array<[string, string | null]> = [];
    // One stable body element — renderSystemBody writes into the element it
    // got from getElementById, and the test reads back through the same one.
    const theBody = bodyEl();
    const doc = { getElementById: (id: string) => (id === 'system-body' ? theBody : null) };
    const source = [
      sliceConst('SETTINGS_SECTIONS'),
      sliceConst('SETTINGS_BUILT'),
      sliceFunction('fmtGeneratedAt'),
      sliceFunction('relativeTime'),
      sliceFunction('compactAge'),
      sliceFunction('statRow'),
      sliceFunction('fmtBytes'),
      sliceFunction('fmtUptime'),
      sliceFunction('systemStateWord'),
      sliceFunction('systemActivityTier'),
      sliceFunction('systemActivitySummary'),
      sliceFunction('emptyBlock'),
      stubIcon('updatedIcon'),
      'function settingsChevron() { return h(\'span\', { class: \'settings-chevron\' }, \'›\'); }',
      'let focusSeen = 0; function applySystemFocus() { focusSeen += 1; }',
      'let sheetOpens = []; function openFailureSheet(item) { sheetOpens.push(item && item.id); }',
      sliceFunction('systemAttentionRow'),
      sliceFunction('systemAttentionSection'),
      sliceFunction('systemActivityRow'),
      sliceFunction('systemActivitySection'),
      sliceFunction('systemSettingsSection'),
      sliceFunction('renderSystemBody'),
      'renderSystemBody(STATUS, attention, activity);',
      'return { body: document.getElementById("system-body"), navs: navs, focusSeen: focusSeen, sheetOpens: sheetOpens, renderAgain: () => renderSystemBody(STATUS, attention, activity) };',
    ].join('\n');
    const out = new Function(
      'h', 'document', 'state', 'navigate', 'navs', 'STATUS', 'attention', 'activity', 'refreshSystemStatus',
      source,
    )(
      makeEl, doc, state,
      (v: string, id?: string) => navs.push([v, id ?? null]),
      navs, STATUS, attention, activity,
      () => { throw new Error('refreshSystemStatus must not run in this test'); },
    ) as {
      body: FakeEl; navs: Array<[string, string | null]>; focusSeen: number;
      sheetOpens: string[]; renderAgain: () => void;
    };
    return out;
  }

  it('renders Needs attention → System status → Activity → Settings, in that order', () => {
    const state = { systemFocusId: null, offline: false };
    const { body } = runBody(state);
    const sections = body.children.filter(isEl).filter((e) => String(e.attrs['class']).split(' ').includes('list-block'));
    const titles = sections.map((s) => {
      const title = findByClass(s, 'list-block-title')[0];
      return title ? textOf(title).trim() : '';
    });
    assert.deepEqual(titles, ['Needs attention', 'System status', 'What it ran and decided', 'Settings']);
  });

  it('an empty attention list says "Nothing needs you." — failures-only means empty really is clean', () => {
    const { body } = runBody({ systemFocusId: null }, [], []);
    assert.ok(textOf(body).includes('Nothing needs you.'),
      'the empty state must be the clean-state claim, not a blank block');
    assert.ok(!textOf(body).includes('undefined'), 'no field leaks raw');
  });

  it('an attention row opens what it names: a vi- task its conversation, a health verdict the Health section, everything else the failure sheet', () => {
    const state = { systemFocusId: null };
    const { body, navs, sheetOpens } = runBody(state);
    const attention = findByClass(body, 'system-attention-row');
    assert.equal(attention.length, 2);
    // h() wires onclick as an attribute in this sandbox — fire it directly.
    (attention[0].attrs['onclick'] as () => void)();
    assert.deepEqual(navs, [['conversation', 'vi-abc123456789']],
      'a row carrying a task opens the conversation — nothing else, no turn written');
    (attention[1].attrs['onclick'] as () => void)();
    assert.deepEqual(sheetOpens, ['job-nightly'],
      'a rowless failure opens its detail sheet — never a dead-end re-highlight');
  });

  it('a doctor-problem attention row navigates into the Health section', () => {
    const state = { systemFocusId: null };
    const { body, navs, sheetOpens } = runBody(
      state,
      [{ id: 'doctor-1', kind: 'doctor-problem', title: 'Health check reports DEGRADED', detail: '', at: '2026-10-29T10:00:00.000Z', taskId: null }],
      []);
    const attention = findByClass(body, 'system-attention-row');
    assert.equal(attention.length, 1);
    (attention[0].attrs['onclick'] as () => void)();
    assert.deepEqual(navs, [['settings', 'health']], 'the verdict’s detail lives in Health');
    assert.deepEqual(sheetOpens, [], 'no sheet for a verdict — the Health section is the detail');
  });

  it('Settings rows navigate into the existing settings view — built sections only, the rest parked under one row', () => {
    const { body, navs } = runBody({ systemFocusId: null });
    const rows = findByClass(body, 'system-settings-row');
    assert.equal(rows.length, 4, 'only the built sections render as taps: ' + rows.length);
    const models = rows.find((r) => textOf(r).indexOf('Models') !== -1);
    (models?.attrs['onclick'] as () => void | undefined)?.();
    assert.ok(navs.some(([v, id]) => v === 'settings' && id === 'models'));
    const later = findByClass(body, 'system-settings-later');
    assert.equal(later.length, 1, 'the five unbuilt sections park under ONE quiet row');
    for (const name of ['Voice', 'Notifications', 'Connections', 'Data', 'Assistant']) {
      assert.ok(textOf(later[0]).includes(name), 'the parked row names ' + name);
    }
  });

  it('stats collapse: the telemetry blocks hide behind a System status disclosure (default collapsed)', () => {
    const state = { systemFocusId: null, systemStatsOpen: false };
    const { body, renderAgain } = runBody(state);
    assert.ok(textOf(body).includes('System status'), 'the disclosure head renders');
    assert.ok(!textOf(body).includes('Live workers'), 'collapsed means no stat rows');
    assert.ok(textOf(body).includes('Needs attention'), 'attention is never wrapped');
    state.systemStatsOpen = true;
    renderAgain();
    assert.ok(textOf(body).includes('Live workers'), 'expanded shows the stat rows');
  });

  it('Activity collapses to one summary row by default; expanded is the full list plus Show less', () => {
    const state = { systemFocusId: null, systemActivityOpen: false };
    const summary = [
      { id: 'a1', kind: 'lane', title: 'run 1', detail: '', at: '2026-10-29T11:05:00.000Z', state: 'failed' },
      ...Array.from({ length: 5 }, (_x, i) => ({ id: 'r' + i, kind: 'lane', title: 'run', detail: '', at: '2026-10-29T10:0' + i + ':00.000Z', state: 'ran' })),
    ];
    const { body } = runBody(state, ATTENTION, summary as unknown as typeof ACTIVITY);
    const summaryBtn = findByClass(body, 'system-activity-summary');
    assert.equal(summaryBtn.length, 1, 'exactly one summary row while collapsed');
    assert.ok(textOf(summaryBtn[0]).includes('1 failed'), 'the summary counts the problem: ' + textOf(summaryBtn[0]));
    assert.ok(textOf(summaryBtn[0]).includes('5 ran'));
    assert.equal(findByClass(body, 'system-activity-row').length, 0, 'no full rows while collapsed');
  });
});

// ---------------------------------------------------------------------------
// The deep link
// ---------------------------------------------------------------------------

describe('consumeNotificationLink: #c= and #sys=', () => {
  function runWithHash(hash: string) {
    const calls: { replaced: string | null } = { replaced: null };
    const { consumeNotificationLink } = new Function(
      'location', 'history',
      sliceFunction('consumeNotificationLink') + '\n; return { consumeNotificationLink };',
    )(
      // pathname/search are read on the clear path — undefined + undefined is
      // NaN, so the stub carries the real empty strings.
      { hash, pathname: '/app.html', search: '' },
      { replaceState: (_a: unknown, _b: unknown, url: string) => { calls.replaced = url; } },
    ) as { consumeNotificationLink: () => { conversationId: string | null; systemFocusId: string | null } };
    // `calls` is a holder ON PURPOSE: a destructured primitive would snapshot
    // null before the stub ever runs.
    return { consumeNotificationLink, calls };
  }

  it('parses #sys= into the system focus id and clears the fragment', () => {
    const { consumeNotificationLink, calls } = runWithHash('#sys=lane-f1');
    const link = consumeNotificationLink();
    assert.equal(link.systemFocusId, 'lane-f1');
    assert.equal(link.conversationId, null);
    assert.ok(calls.replaced && !String(calls.replaced).includes('#sys='), 'the fragment is cleared so a reload never jumps back');
  });

  it('parses #c= into the conversation id and clears the fragment', () => {
    const { consumeNotificationLink } = runWithHash('#c=vi-abc123456789');
    const link = consumeNotificationLink();
    assert.equal(link.conversationId, 'vi-abc123456789');
    assert.equal(link.systemFocusId, null);
  });

  it('no fragment reads as no link', () => {
    const { consumeNotificationLink } = runWithHash('');
    const link = consumeNotificationLink();
    assert.equal(link.conversationId, null);
    assert.equal(link.systemFocusId, null);
  });
});

// ---------------------------------------------------------------------------
// Brief 02 helpers — plain words, tiers, the collapsed summary, error cleaning
// ---------------------------------------------------------------------------

function sliceHelpers(names: string[]): string {
  return names.map((n) => sliceFunction(n)).join('\n');
}

function runHelpers(source: string) {
  return new Function(
    'h', 'state', 'relativeTime', 'source',
    source,
  )(makeEl, {}, (iso: string) => 'rel(' + String(iso) + ')') as Record<string, unknown>;
}

describe('systemStateWord: machine vocabulary gets plain words', () => {
  it('maps the maintenance/validation tokens; keeps the plain ones', () => {
    const { systemStateWord } = runHelpers(
      sliceHelpers(['systemStateWord']) + '\n; return { systemStateWord };',
    ) as { systemStateWord: (s: unknown) => string };
    assert.equal(systemStateWord('validation-failed'), 'Didn’t pass checks');
    assert.equal(systemStateWord('not-due'), 'Not due yet');
    assert.equal(systemStateWord('rejected_stale'), 'Set aside — out of date');
    assert.equal(systemStateWord('rejected stale'), 'Set aside — out of date');
    assert.equal(systemStateWord('rejected_auto'), 'Looked at, not applied');
    assert.equal(systemStateWord('failure-backoff'), 'Waiting after a failure');
    assert.equal(systemStateWord('report-only'), 'Watch only');
    assert.equal(systemStateWord('failed'), 'Failed', 'existing entries keep their words');
    assert.equal(systemStateWord('skipped'), 'Skipped');
  });
});

describe('systemActivityTier: problems read first, quiet rows dim', () => {
  function tier(item: Record<string, unknown>): string {
    const { systemActivityTier } = runHelpers(
      sliceHelpers(['systemStateWord', 'systemActivityTier']) + '\n; return { systemActivityTier };',
    ) as { systemActivityTier: (i: unknown) => string };
    return systemActivityTier(item);
  }
  it('a failed state is a problem; a skipped state is quiet', () => {
    assert.equal(tier({ state: 'failed' }), 'problem');
    assert.equal(tier({ state: 'skipped' }), 'quiet');
    assert.equal(tier({ state: 'blocked' }), 'problem');
    assert.equal(tier({ state: 'validation-failed' }), 'problem');
  });
  it('a finding counts by its occurrences — 0 is quiet', () => {
    assert.equal(tier({ kind: 'finding', state: '', detail: '2 occurrence(s)' }), 'problem');
    assert.equal(tier({ kind: 'finding', state: '', detail: '0 occurrence(s)' }), 'quiet');
  });
});

describe('systemActivitySummary: one line, zero-noise', () => {
  function summary(items: Array<Record<string, unknown>>): string {
    const { systemActivitySummary } = runHelpers(
      sliceHelpers(['systemStateWord', 'systemActivityTier', 'systemActivitySummary']) + '\n; return { systemActivitySummary };',
    ) as { systemActivitySummary: (i: unknown) => string };
    return systemActivitySummary(items);
  }
  it('80 items summarize to counts + last run; an empty list is empty', () => {
    const items = [
      { state: 'failed', at: '2026-10-29T11:05:00.000Z' },
      ...Array.from({ length: 9 }, () => ({ state: 'skipped', at: '2026-10-29T10:00:00.000Z' })),
      ...Array.from({ length: 70 }, () => ({ state: 'ran', at: '2026-10-29T09:00:00.000Z' })),
    ];
    const label = summary(items);
    assert.ok(label.includes('1 failed'), label);
    assert.ok(label.includes('9 skipped'), label);
    assert.ok(label.includes('70 ran'), label);
    assert.ok(label.includes('last run'), label);
    assert.ok(label.indexOf('1 failed') < label.indexOf('9 skipped'), 'bucket order: failed first');
    assert.ok(label.indexOf('9 skipped') < label.indexOf('70 ran'), 'ran comes last');
    assert.equal(summary([]), '', 'an empty list yields no label');
  });
  it('needs-you and didn’t-pass-checks count alongside failed, not inside it', () => {
    const label = summary([
      { state: 'needs you', at: '2026-10-29T11:00:00.000Z' },
      { state: 'validation-failed', at: '2026-10-29T10:00:00.000Z' },
    ]);
    assert.ok(label.includes('1 needs you'), label);
    assert.ok(label.includes('1 didn’t pass checks'), label);
    assert.ok(!label.includes('failed'), label);
  });
});

describe('cleanFailureError: the operator reads the reason, not the wrapper', () => {
  function clean(input: unknown): string {
    const { cleanFailureError } = runHelpers(
      sliceHelpers(['cleanFailureError']) + '\n; return { cleanFailureError };',
    ) as { cleanFailureError: (i: unknown) => string };
    return cleanFailureError(input);
  }
  it('drops the Command failed wrapper line when a real error follows; never leaks \r', () => {
    const out = clean('Command failed: python run_x.py\r\n❌ Restore drill failed: No backups found\r\n');
    assert.ok(out.includes('No backups found'), out);
    assert.ok(!out.includes('Command failed'), out);
    assert.ok(!out.includes('\r'), 'carriage returns are collapsed');
  });
  it('keeps a bare error as-is; empty input gets no line', () => {
    assert.equal(clean('Restore drill failed: No backups found'), 'Restore drill failed: No backups found');
    assert.equal(clean(''), '');
    assert.equal(clean(null), '');
  });
});

describe('settingsRightSlot scoping: the bulk enable is a Models/index action', () => {
  function run(state: Record<string, unknown>) {
    return new Function(
      'h', 'state', 'topNavActions', 'settingsAnyOff', 'settingsResetAll', 'reloadIcon', 'profileChip',
      sliceFunction('settingsRightSlot') + '\n; return { settingsRightSlot };',
    )(
      makeEl, state,
      () => makeEl('div', { class: 'nav-stub' }),
      () => true, // something is always off — the guard is what varies
      () => { throw new Error('settingsResetAll must not run in this test'); },
      () => makeEl('i', null),
      () => null, // profileChip: covered by profile-chip-ui.test.ts
    ) as { settingsRightSlot: () => FakeEl };
  }
  it('Health keeps only the refresh; Models keeps the bulk enable', () => {
    const health = run({ settingsModels: [{ enabled: false }], settingsSubview: 'health' }).settingsRightSlot();
    assert.ok(!textOf(health).includes('Turn everything on'), 'no bulk enable inside Health');
    const models = run({ settingsModels: [{ enabled: false }], settingsSubview: 'models' }).settingsRightSlot();
    assert.ok(textOf(models).includes('Turn everything on'), 'the bulk enable lives on Models');
  });
});

describe('settings scroll reset: a section switch starts at the top on phone', () => {
  it('showSettings scrolls to y=0 on a non-split viewport', () => {
    let scrolledTo: number | null = null;
    const state: Record<string, unknown> = { settingsSubview: 'models', settingsModels: [] };
    const shellNode = makeEl('div', { class: 'settings-shell' });
    const fakeWindow = { scrollTo: (x: number, y: number) => { scrolledTo = y; void x; } };
    new Function(
      'h', 'state', 'isSplitViewport', 'viewRoot', 'backBar', 'settingsRightSlot',
      'settingsSectionName', 'settingsShell', 'renderSettingsBody', 'loadSettings',
      'stopPolling', 'stopLiveWatch', 'disconnectStream', 'stopAllAudio',
      'showNotice', 'focusViewHeading', 'window',
      sliceFunction('showSettings') + '\n; showSettings("models");',
    )(
      makeEl, state,
      () => false, // phone — the defect is the phone path
      () => makeEl('div', { id: 'view-root' }),
      () => makeEl('div', { class: 'back-bar' }),
      () => makeEl('div', { class: 'topbar-actions' }),
      () => 'Models',
      () => shellNode,
      () => { /* body re-render stub */ },
      () => { /* no network in this test */ },
      () => { }, () => { }, () => { }, () => { },
      () => { }, () => { },
      fakeWindow,
    );
    assert.equal(scrolledTo, 0, 'the section switch must land at the top');
  });
});

// ---------------------------------------------------------------------------
// Brief 03 — the six unbuilt sections park under one quiet row
// ---------------------------------------------------------------------------

function runSettingsList(fnName: string, section: string) {
  const source = [
    sliceConst('SETTINGS_SECTIONS'),
    sliceConst('SETTINGS_BUILT'),
    sliceFunction(fnName),
    `return { out: ${fnName}(${JSON.stringify(section)}) };`,
  ].join('\n');
  return new Function(
    'h', 'state', 'settingsCountLabel', 'isSplitViewport', 'settingsShell', 'settingsPaneContent',
    'navigate', 'settingsChevron',
    source,
  )(
    makeEl, {},
    () => '—',
    () => false,
    () => makeEl('div', { class: 'settings-shell' }),
    () => makeEl('div', { class: 'settings-pane' }),
    () => { throw new Error('navigate must not run in this test'); },
    () => makeEl('span', { class: 'settings-chevron' }, '›'),
  ) as { out: FakeEl };
}

describe('settings lists park the unbuilt sections (brief 03)', () => {
  it('systemSettingsSection: exactly the 4 built taps + one Coming-later row naming the five', () => {
    const { out } = runSettingsList('systemSettingsSection', '');
    const rows = findByClass(out, 'system-settings-row');
    assert.equal(rows.length, 4, 'only built sections render as buttons: ' + rows.map((r) => textOf(r)).join(', '));
    const names = rows.map((r) => textOf(r));
    assert.ok(names.some((n) => n.includes('Models')) && names.some((n) => n.includes('Passwords')) && names.some((n) => n.includes('Health')) && names.some((n) => n.includes('About')), names.join(', '));
    const later = findByClass(out, 'system-settings-later');
    assert.equal(later.length, 1);
    for (const name of ['Voice', 'Notifications', 'Connections', 'Data', 'Assistant']) {
      assert.ok(textOf(later[0]).includes(name), 'the parked row names ' + name);
    }
    assert.equal((later[0].attrs['onclick'] as unknown), undefined, 'the parked row is not a tap');
    assert.notEqual(later[0].tag, 'button', 'a parked row is a plain row, never a button');
  });

  it('settingsRail("index"): 4 built items + 1 later row; no not-built taps remain', () => {
    const { out } = runSettingsList('settingsRail', 'index');
    const items = findByClass(out, 'settings-rail-item');
    assert.equal(items.length, 4, 'only the built sections are rail items: ' + items.map((r) => textOf(r)).join(', '));
    assert.equal(findByClass(out, 'settings-rail-later').length, 1, 'one Coming-later row');
    const soonButtons = findByClass(out, 'settings-rail-soon').filter((e) => e.tag === 'button');
    assert.equal(soonButtons.length, 0, 'no not-built button items remain');
    const models = items.find((r) => textOf(r).includes('Models'));
    assert.ok(models, 'Models keeps its item');
    assert.ok(findByClass(models as FakeEl, 'settings-rail-count').length === 1, 'Models keeps its count label');
  });
});

