/**
 * Free/Paid group master knobs (vi-f829d3c382e9, 2026-10-29): one tri-state
 * select-all box per tier section — checked = every model on, empty = all off,
 * dash = mixed; a tap on a mixed/empty box turns the whole group on.
 *
 * Tests the REAL source, never a hand copy: the settings block is sliced from
 * public/app.js between its section comment and the Desktop split section and
 * run through new Function() with a stubbed DOM (the settings-ui.test.ts
 * idiom). The one deviation from that harness: h() keeps FUNCTION attributes
 * as functions, so a rendered element's `onclick` can actually be fired —
 * these cases are about operator taps, so they must click, not call.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function appSrc(): string {
  return readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
}

function sliceFrom(src: string, startNeedle: string, endNeedle: string, label: string): string {
  const start = src.indexOf(startNeedle);
  assert.ok(start !== -1, `${label}: start anchor not found in public/app.js`);
  const end = src.indexOf(endNeedle, start);
  assert.ok(end !== -1, `${label}: end anchor not found in public/app.js`);
  return src.slice(start, end);
}

/** Slice a function by name: from `function <name>(` to the next top-level `function `. */
function sliceFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `${name} not found in public/app.js`);
  const rest = src.slice(start);
  const m = /\nfunction \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

// ---------------------------------------------------------------------------
// Fake DOM (the settings-ui.test.ts FakeEl idiom, function attrs preserved)
// ---------------------------------------------------------------------------

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  children: unknown[];
  appended: unknown[];
  append: (...kids: unknown[]) => void;
  appendChild: (kid: unknown) => void;
  replaceChildren: (...kids: unknown[]) => void;
  setAttribute: (k: string, v: unknown) => void;
  listeners: Record<string, Array<(...a: unknown[]) => void>>;
  addEventListener: (type: string, fn: (...a: unknown[]) => void) => void;
  click: () => void;
  value: string;
  hidden: boolean;
  querySelector: (s: string) => FakeEl | null;
}

function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  const init: unknown[] = children.flat(Infinity);
  const rec: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) {
        rec['data-' + dk] = String(dv);
      }
    } else if (typeof v === 'function') {
      rec[k] = v; // an event handler stays callable, never stringified
    } else {
      rec[k] = v === true ? '' : String(v);
    }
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
    value: '',
    hidden: false,
    querySelector: () => null,
  };
  return el;
}

function svgStub(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  return makeEl(tag, attrs, ...children);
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
  if ('text' in node) return String((node as { text: unknown }).text);
  if (isEl(node)) return node.children.map(textOf).join('');
  return '';
}

function findAll(root: FakeEl, cls: string): FakeEl[] {
  return walk(root).filter((e) => String(e.attrs['class'] ?? '').split(' ').includes(cls));
}

/** Fire a rendered element's inline handler with a fake event. */
function clickEl(el: FakeEl, stopSpy?: { stopped: boolean }): void {
  const fn = el.attrs['onclick'];
  assert.equal(typeof fn, 'function', 'element carries an inline click handler');
  (fn as (ev: unknown) => void)({ stopPropagation() { if (stopSpy) stopSpy.stopped = true; } });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** One assistant whose Free and Paid tiers are BOTH partly on: 4 free live
 *  (3 on, 1 off), 3 paid live (2 on, 1 off), 1 retired row. */
function groupCli(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'agy', name: 'agy', status: 'ok', statusText: 'Ready', quota: null,
    enabled: true,
    models: [
      { id: 'f1', name: 'f1', key: 'agy/f1', enabled: true, free: true },
      { id: 'f2', name: 'f2', key: 'agy/f2', enabled: true, free: true,
        keys: ['agy/f2', 'agy/f2[1m]'] },
      { id: 'f3', name: 'f3', key: 'agy/f3', enabled: true, free: true },
      { id: 'f4', name: 'f4', key: 'agy/f4', enabled: false, free: true },
      { id: 'p1', name: 'p1', key: 'agy/p1', enabled: true },
      { id: 'p2', name: 'p2', key: 'agy/p2', enabled: true },
      { id: 'p3', name: 'p3', key: 'agy/p3', enabled: false },
      { id: 'r1', name: 'r1', key: 'agy/r1', enabled: true, retired: true },
    ],
    ...overrides,
  };
}

function freshState() {
  return {
    settingsModels: null as Record<string, unknown>[] | null,
    settingsError: null,
    settingsOpen: new Set<string>(),
    settingsSectionOpen: new Map<string, boolean>(),
    settingsSectionPage: new Map<string, number>(),
    settingsSubview: 'models',
    settingsQuery: '',
    settingsOnlyOff: false,
    view: 'settings',
    offline: false,
  };
}

interface Env {
  state: ReturnType<typeof freshState>;
  apiCalls: Array<{ path: string; method: string; body: unknown }>;
  apiError: Error | null;
  notices: string[];
  patchSnapshotBody: unknown;
}

function makeEnv(): Env {
  return { state: freshState(), apiCalls: [], apiError: null, notices: [], patchSnapshotBody: null };
}

interface SettingsApi {
  settingsGroupState: (c: Record<string, unknown>, rows: Record<string, unknown>[]) => 'all' | 'none' | 'mixed';
  settingsToggleModelGroup: (c: Record<string, unknown>, rows: Record<string, unknown>[]) => void;
  settingsCliCard: (c: Record<string, unknown>) => FakeEl;
  settingsModelEnabled: (c: Record<string, unknown>, m: Record<string, unknown>) => boolean;
}

function settingsFns(env: Env): SettingsApi {
  const src = appSrc();
  const slice = sliceFrom(src, '// Settings & Models view (WP3, 2026-10-24)',
    '// Desktop master-detail split (UI redesign phase 2)', 'settings block');
  const relativeTimeSrc = sliceFrom(src, 'function relativeTime(iso) {', '\n}\n', 'relativeTime') + '\n}\n';
  // WP-B (2026-11-08): settingsModelRow/RetiredRow reference splitModelEffort — extract its declarations.
  const splitStart = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const splitEnd = src.indexOf('\nfunction ', src.indexOf('function splitModelEffort(') + 1);
  const splitSlice = splitEnd > splitStart ? src.slice(splitStart, splitEnd) : '';
  // WP-4 (2026-11-09): modelDisplay and prettifyModelName needed by settingsModelRow
  const modelDisplaySlice = sliceFn(src, 'modelDisplay');
  const prettifySlice = sliceFn(src, 'prettifyModelName');
  // workerModelShown is needed by modelDisplay
  const wmStart = src.indexOf('function workerModelShown(');
  const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const workerModelSlice = src.slice(wmStart, wmEnd);

  const factory = new Function(
    'state', 'h', 'svgEl', 'api', 'showNotice', 'viewRoot', 'backBar',
    'topNavActions', 'isSplitViewport', 'stopPolling', 'stopLiveWatch',
    'disconnectStream', 'stopAllAudio', 'focusViewHeading', 'emptyBlock',
    `${relativeTimeSrc}\n${splitSlice}\n${workerModelSlice}\n${modelDisplaySlice}\n${prettifySlice}\n${slice}\n; return { settingsGroupState, settingsToggleModelGroup, settingsCliCard, settingsModelEnabled };`
  );

  const fakePane = makeEl('div', { class: 'settings-pane' });
  global.document = {
    querySelector: (s: string) => (s === '.settings-pane' ? fakePane : null),
    querySelectorAll: () => [],
  } as any;

  return factory(
    env.state,
    makeEl,
    svgStub,
    async (path: string, opts: Record<string, unknown> = {}): Promise<any> => {
      env.apiCalls.push({ path, method: (opts.method as string) || 'GET', body: opts.body });
      if (env.apiError) throw env.apiError;
      if (path === '/settings/models' && opts.method === 'PATCH') {
        return env.patchSnapshotBody ?? { ok: true, changed: [], workers: [] };
      }
      return {};
    },
    (msg: unknown) => { env.notices.push(String(msg)); },
    () => makeEl('main', { id: 'view-root' }, 'VIEW-ROOT'),
    (title: string) => makeEl('div', { class: 'topbar' }, 'BACKBAR:' + title),
    () => [],
    () => false, // isSplitViewport — phone layout in tests
    () => {}, () => {}, () => {}, () => {}, () => {},
    (title: string, hint: string) => makeEl('div', { class: 'empty' }, title, hint),
  ) as unknown as SettingsApi;
}

/** Render the expanded assistant card for `cli` (the operator's real path). */
function renderCard(env: Env, cli: Record<string, unknown>): FakeEl {
  env.state.settingsModels = [cli];
  env.state.settingsOpen.add(String(cli.id));
  return settingsFns(env).settingsCliCard(cli);
}

function sectionOf(card: FakeEl, id: string): FakeEl {
  const found = walk(card).filter((e) =>
    String(e.attrs['class'] ?? '').split(' ').includes('settings-section') &&
    e.attrs['data-section'] === id);
  assert.equal(found.length, 1, `exactly one "${id}" section`);
  return found[0];
}

function knobIn(card: FakeEl, id: string): FakeEl {
  const knobs = findAll(sectionOf(card, id), 'settings-group-toggle');
  assert.equal(knobs.length, 1, `the ${id} section head carries one master knob`);
  return knobs[0];
}

function lastPatch(env: Env): { model?: Record<string, boolean>; cli?: Record<string, boolean> } {
  const calls = env.apiCalls.filter((c) => c.method === 'PATCH');
  assert.ok(calls.length > 0, 'a PATCH was sent');
  return JSON.parse(String(calls[calls.length - 1].body));
}

function modelsOf(c: Record<string, unknown>): Record<string, unknown>[] {
  return c.models as Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Free/Paid group master knobs', () => {
  it('(a) mixed groups get a knob each, only in the Free/Paid heads', () => {
    const env = makeEnv();
    const cli = groupCli();
    const card = renderCard(env, cli);

    assert.equal(findAll(card, 'settings-group-toggle').length, 2,
      'Free and Paid each carry one knob — Retired never does');

    const freeKnob = knobIn(card, 'free');
    const paidKnob = knobIn(card, 'paid');
    assert.equal(freeKnob.attrs['aria-checked'], 'mixed', '3 of 4 free on → dash');
    assert.equal(paidKnob.attrs['aria-checked'], 'mixed', '2 of 3 paid on → dash');
    assert.equal(freeKnob.attrs['role'], 'checkbox', 'the WAI-ARIA tri-state checkbox idiom');
    assert.equal(freeKnob.attrs['aria-label'], 'All Free models');
    assert.equal(paidKnob.attrs['aria-label'], 'All Paid models');
    assert.equal(findAll(sectionOf(card, 'retired'), 'settings-group-toggle').length, 0,
      'the Retired head is title + count + chevron only');

    // The title/chevron button still owns collapse.
    const toggles = findAll(sectionOf(card, 'free'), 'settings-section-toggle');
    assert.equal(toggles.length, 1, 'one collapse button per section head');
    assert.equal(toggles[0].attrs['aria-expanded'], 'true', 'Free starts open');
    clickEl(toggles[0]);
    assert.equal(env.state.settingsSectionOpen.get('agy:free'), false, 'the tap collapsed it');
    const card2 = settingsFns(env).settingsCliCard(cli);
    const toggles2 = findAll(sectionOf(card2, 'free'), 'settings-section-toggle');
    assert.equal(toggles2[0].attrs['aria-expanded'], 'false', 'the re-render reads collapsed');
    assert.equal(findAll(sectionOf(card2, 'free'), 'settings-model').length, 0,
      'a collapsed section renders no rows');
  });

  it('(b) tapping a mixed Free knob turns every free model on — folded keys included', () => {
    const env = makeEnv();
    const cli = groupCli();
    const card = renderCard(env, cli);
    const stop = { stopped: false };

    clickEl(knobIn(card, 'free'), stop);

    assert.equal(stop.stopped, true, 'stopPropagation — the knob tap never also collapses the section');
    assert.equal(env.apiCalls.length, 1, 'one PATCH');
    assert.equal(env.apiCalls[0].method, 'PATCH');
    const body = lastPatch(env);
    assert.deepEqual(body.model, {
      'agy/f1': true,
      'agy/f2': true,
      'agy/f2[1m]': true, // the folded context variant rides along
      'agy/f3': true,
      'agy/f4': true,
    }, 'every free key on, paid keys untouched');
    assert.equal('cli' in body, false, 'the assistant was already on — no cli field');

    // Optimistic render: the rows the operator sees all read on.
    const rows = modelsOf(cli).filter((m) => !m.retired && m.free);
    assert.ok(rows.every((m) => m.enabled === true), 'free rows flipped on optimistically');
    const paidRows = modelsOf(cli).filter((m) => !m.retired && !m.free);
    assert.equal(paidRows[2].enabled, false, 'paid rows are untouched');
    const card2 = settingsFns(env).settingsCliCard(cli);
    const switches = findAll(sectionOf(card2, 'free'), 'settings-switch');
    assert.equal(switches.length, 4, 'four free row switches');
    assert.ok(switches.every((s) => s.attrs['aria-pressed'] === 'true'), 'every free switch reads on');
    assert.equal(knobIn(card2, 'free').attrs['aria-checked'], 'true', 'the knob now reads all-on');
  });

  it('(c) tapping an all-on Paid knob turns every paid model off', () => {
    const env = makeEnv();
    const cli = groupCli();
    for (const m of modelsOf(cli)) m.enabled = true;
    const card = renderCard(env, cli);

    assert.equal(knobIn(card, 'paid').attrs['aria-checked'], 'true', 'all paid on → checked');
    clickEl(knobIn(card, 'paid'));

    const body = lastPatch(env);
    assert.deepEqual(body.model, { 'agy/p1': false, 'agy/p2': false, 'agy/p3': false },
      'every paid key off, no free keys in the body');
    assert.equal('cli' in body, false, 'turning rows off never touches the assistant switch');
    assert.ok(modelsOf(cli).filter((m) => !m.retired && !m.free).every((m) => m.enabled === false),
      'paid rows flipped off optimistically');
    assert.equal(modelsOf(cli).filter((m) => !m.retired && m.free).every((m) => m.enabled === true), true,
      'free rows stay on');
  });

  it('(d) with the assistant switched off both knobs read empty, and a tap turns the assistant on too', () => {
    const env = makeEnv();
    const cli = groupCli({ enabled: false });
    for (const m of modelsOf(cli)) m.enabled = true; // every model flag on, the assistant off
    const card = renderCard(env, cli);

    assert.equal(knobIn(card, 'free').attrs['aria-checked'], 'false', 'effective state is off, so empty');
    assert.equal(knobIn(card, 'paid').attrs['aria-checked'], 'false');

    clickEl(knobIn(card, 'free'));

    const body = lastPatch(env);
    assert.deepEqual(body.cli, { agy: true }, 'the assistant switch is flipped on with the group');
    assert.deepEqual(body.model, {
      'agy/f1': true, 'agy/f2': true, 'agy/f2[1m]': true, 'agy/f3': true, 'agy/f4': true,
    }, 'the free keys are turned on so the rows match the knob');
    assert.equal(cli.enabled, true, 'optimistic: the assistant reads on immediately');
  });

  it('(e) settingsGroupState covers all, none, mixed and the assistant-off case', () => {
    const { settingsGroupState } = settingsFns(makeEnv());
    assert.equal(settingsGroupState({ enabled: true }, []), 'none', 'no rows → nothing to turn on');
    assert.equal(settingsGroupState({ enabled: true }, [{ enabled: true }, { enabled: true }]), 'all');
    assert.equal(settingsGroupState({ enabled: true }, [{ enabled: true }, { enabled: false }]), 'mixed');
    assert.equal(settingsGroupState({ enabled: true }, [{ enabled: false }, { enabled: false }]), 'none');
    assert.equal(settingsGroupState({ enabled: false }, [{ enabled: true }, { enabled: true }]), 'none',
      'every flag on but the assistant off → the effective state is none');
  });
});
