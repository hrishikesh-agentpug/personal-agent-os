/**
 * Devin on the Models page (2026-11-15): the usage window, the Free/Paid tiers
 * and per-model-effort prices, rendered by the REAL settings source sliced
 * from public/app.js (the settings-models-group-toggle.test.ts harness —
 * fake DOM, function attributes kept callable). The input is the SERVER
 * payload shape (GET /api/v1/settings/models), run through the real
 * adaptSettingsSnapshot first, so the adapter and the renderer are pinned
 * together: a field the adapter drops fails here.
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
// Fixtures — the server payload for one devin worker
// ---------------------------------------------------------------------------

const RESET_ISO = new Date(Date.now() + (15 * 60 + 57) * 60_000).toISOString();

function row(id: string, label: string, free: boolean, price?: [number, number, number], tier?: string): Record<string, unknown> {
  return {
    id, key: 'devin/' + id, label, enabled: true, sources: ['cli-catalog'], is_default: false, free,
    limited_until: null, limited_source: null, toggle_keys: ['devin/' + id],
    ...(price ? { price: { input: price[0], output: price[1], cache_read: price[2] } } : {}),
    ...(tier ? { cost_tier: tier } : {}),
  };
}

function devinPayload(over: { usedPct?: number; statusDetail?: string | null } = {}): Record<string, unknown> {
  return {
    ok: true,
    workers: [{
      id: 'devin', name: 'devin', priority: 5, manual_only: false, enabled: true,
      status: { kind: 'ready', label: 'Ready', detail: over.statusDetail ?? null, until: null },
      models: [
        row('swe-2-high', 'SWE-2 High', true, [0, 0, 0], 'Free'),
        row('swe-2-medium', 'SWE-2 Medium', true, [0, 0, 0], 'Free'),
        row('claude-fable-5-1-medium', 'Claude Fable 5.1 Medium', false, [6, 30, 0.6], 'High cost'),
        row('claude-fable-5-1-high', 'Claude Fable 5.1 High', false, [10, 50, 0.25], 'High cost'),
        row('claude-opus-5-5-medium', 'Claude Opus 5.5 Medium', false, [5, 25, 0.5], 'High cost'),
        row('claude-opus-5-5-high', 'Claude Opus 5.5 High', false, [5, 25, 0.5], 'High cost'),
        row('mystery', 'Mystery', false, undefined, 'Medium cost'),
      ],
      models_total: 7, models_enabled: 7, models_deprecated: 0, models_free: 2, models_paid: 5,
      models_note: '7 current', efforts: [],
      quota: {
        available: true, source: 'provider-api', confidence: 'measured',
        measured_at: new Date(Date.now() - 4 * 60_000).toISOString(), age_ms: 240_000, stale: false,
        windows: [{ minutes: 0, label: 'Pro', used_pct: over.usedPct ?? 9, resets_at: RESET_ISO, pool: null, scope: 'paid' }],
        note: null,
      },
      cooldown: null, benches: [], cost: null, price: null,
    }],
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

interface Env { state: ReturnType<typeof freshState> }
function makeEnv(): Env {
  return { state: freshState() };
}

interface SettingsApi {
  settingsGroupState: (c: Record<string, unknown>, rows: Record<string, unknown>[]) => 'all' | 'none' | 'mixed';
  settingsToggleModelGroup: (c: Record<string, unknown>, rows: Record<string, unknown>[]) => void;
  settingsCliCard: (c: Record<string, unknown>) => FakeEl;
  settingsModelEnabled: (c: Record<string, unknown>, m: Record<string, unknown>) => boolean;
}

interface Api extends SettingsApi {
  adaptSettingsSnapshot: (body: unknown) => Record<string, unknown>[];
  settingsDominantPrice: (c: Record<string, unknown>) => { key: string; count: number } | null;
  settingsModelFact: (m: Record<string, unknown>, dom: unknown) => string;
}

function fns(env: Env): Api {
  const src = appSrc();
  const slice = sliceFrom(src, '// Settings & Models view (WP3, 2026-10-24)',
    '// Desktop master-detail split (UI redesign phase 2)', 'settings block');
  const relativeTimeSrc = sliceFrom(src, 'function relativeTime(iso) {', '\n}\n', 'relativeTime') + '\n}\n';
  const splitStart = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const splitEnd = src.indexOf('\nfunction ', src.indexOf('function splitModelEffort(') + 1);
  const splitSlice = src.slice(splitStart, splitEnd);
  const wmStart = src.indexOf('function workerModelShown(');
  const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const factory = new Function(
    'state', 'h', 'svgEl', 'api', 'showNotice', 'viewRoot', 'backBar',
    'topNavActions', 'isSplitViewport', 'stopPolling', 'stopLiveWatch',
    'disconnectStream', 'stopAllAudio', 'focusViewHeading', 'emptyBlock',
    `${relativeTimeSrc}\n${splitSlice}\n${src.slice(wmStart, wmEnd)}\n${sliceFn(src, 'modelDisplay')}\n${sliceFn(src, 'prettifyModelName')}\n${slice}\n; return { settingsGroupState, settingsToggleModelGroup, settingsCliCard, settingsModelEnabled, adaptSettingsSnapshot, settingsDominantPrice, settingsModelFact };`,
  );
  const fakePane = makeEl('div', { class: 'settings-pane' });
  global.document = {
    querySelector: (s: string) => (s === '.settings-pane' ? fakePane : null),
    querySelectorAll: () => [],
  } as any;
  return factory(
    env.state, makeEl, svgStub,
    async () => ({}), () => {}, () => makeEl('main', null), () => makeEl('div', null), () => [],
    () => false, () => {}, () => {}, () => {}, () => {}, () => {},
    (title: string) => makeEl('div', { class: 'empty' }, title),
  ) as unknown as Api;
}

function devinCard(env: Env, payload = devinPayload()): { cli: Record<string, unknown>; card: FakeEl; api: Api } {
  const api = fns(env);
  const [cli] = api.adaptSettingsSnapshot(payload);
  env.state.settingsModels = [cli];
  env.state.settingsOpen.add('devin');
  env.state.settingsSectionOpen.set('devin:paid', true); // Paid starts collapsed
  return { cli, card: api.settingsCliCard(cli), api };
}

function sectionOf(card: FakeEl, id: string): FakeEl {
  const found = walk(card).filter((e) =>
    String(e.attrs['class'] ?? '').split(' ').includes('settings-section') && e.attrs['data-section'] === id);
  assert.equal(found.length, 1, `exactly one "${id}" section`);
  return found[0];
}

function rowNamed(section: FakeEl, name: string): FakeEl {
  const rows = findAll(section, 'settings-model').filter((li) => textOf(findAll(li, 'settings-m-name')[0]) === name);
  assert.equal(rows.length, 1, `one row named "${name}" (have: ${findAll(section, 'settings-m-name').map(textOf).join(' | ')})`);
  return rows[0];
}

/** A price-table row by the model name in its pinned column. */
function tableRow(section: FakeEl, name: string): FakeEl {
  const rows = findAll(section, 'settings-grid-row').filter((r) =>
    String(r.attrs['class']).includes('settings-ptable-row') && textOf(findAll(r, 'settings-m-name')[0]) === name);
  assert.equal(rows.length, 1, `one table row for "${name}"`);
  return rows[0];
}

/** A table row's effort slots, in column order: the price text, or '' for an empty column. */
function slots(r: FakeEl): string[] {
  return r.children.filter(isEl).filter((k) => {
    const cls = String(k.attrs['class']);
    return cls.includes('settings-grid-cell') || cls.includes('settings-grid-gap');
  }).map((k) => (String(k.attrs['class']).includes('settings-grid-cell') ? textOf(k) : ''));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Devin on the Models page', () => {
  it('the adapter keeps the window scope and each model\'s own rate and tier', () => {
    const [cli] = fns(makeEnv()).adaptSettingsSnapshot(devinPayload());
    const quota = cli.quota as { windows: Array<Record<string, unknown>> };
    assert.equal(quota.windows[0].scope, 'paid');
    assert.equal(quota.windows[0].pct, 9);
    const models = cli.models as Array<Record<string, unknown>>;
    const byId = (id: string) => models.find((m) => m.id === id)!;
    assert.deepEqual(byId('claude-fable-5-1-high').price, [10, 50]);
    assert.equal(byId('claude-fable-5-1-high').costTier, 'High cost');
    assert.equal(byId('mystery').price, null, 'no stated rate ⇒ none invented');
    assert.equal(byId('mystery').costTier, 'Medium cost');
  });

  it('shows the usage allowance like the other assistants — bar, percent, reset, nothing more', () => {
    const { card } = devinCard(makeEnv());
    const meta = findAll(card, 'settings-meta')[0];
    const rows = findAll(meta, 'settings-q-row');
    assert.equal(rows.length, 1);
    assert.equal(textOf(findAll(rows[0], 'settings-q-k')[0]), 'Pro');
    assert.equal(textOf(findAll(rows[0], 'settings-q-v')[0]), '9%');
    const subs = findAll(meta, 'settings-q-sub').map(textOf);
    assert.equal(subs.length, 1, `only the reset line — no narration (got: ${subs.join(' | ')})`);
    assert.match(subs[0], /^resets /);
  });

  it('no card-level Price line: the prices sit on the model rows', () => {
    const { card } = devinCard(makeEnv());
    const meta = findAll(card, 'settings-meta')[0];
    const keys = findAll(meta, 'settings-meta-k').map(textOf);
    assert.ok(!keys.includes('Price'), `meta keys: ${keys.join(', ')}`);
  });

  it('a spent paid allowance renders as just the full bar — no narration under it', () => {
    const { card } = devinCard(makeEnv(), devinPayload({ usedPct: 100, statusDetail: null }));
    const meta = findAll(card, 'settings-meta')[0];
    assert.equal(findAll(meta, 'settings-q-full').length, 1, 'the full bar');
    assert.equal(findAll(meta, 'settings-q-note').length, 0);
    assert.equal(findAll(meta, 'settings-q-sub').length, 1, 'only the reset time');
  });

  it('free and paid models sit in their own sections; only Paid states the price key', () => {
    const { card } = devinCard(makeEnv());
    const free = sectionOf(card, 'free');
    const paid = sectionOf(card, 'paid');
    assert.deepEqual(findAll(free, 'settings-m-name').map(textOf), ['SWE-2']);
    assert.deepEqual(findAll(paid, 'settings-m-name').map(textOf).sort(), ['Fable 5.1', 'Mystery', 'Opus 5.5'].sort());
    assert.deepEqual(findAll(paid, 'settings-section-unit').map(textOf), ['per 1M tokens, in/out']);
    assert.equal(findAll(free, 'settings-section-unit').length, 0, 'free models have no price to key');
  });

  it('models priced per effort form ONE table: column 1 the model, one column per effort named once', () => {
    const { card } = devinCard(makeEnv());
    const paid = sectionOf(card, 'paid');
    const tables = findAll(paid, 'settings-ptable');
    assert.equal(tables.length, 1);
    const heads = findAll(tables[0], 'settings-ptable-head');
    assert.equal(heads.length, 1, 'one header row');
    assert.deepEqual(findAll(heads[0], 'settings-grid-label').map(textOf), ['Medium', 'High']);
    const fable = tableRow(paid, 'Fable 5.1');
    const first = fable.children.filter(isEl)[0];
    assert.ok(String(first.attrs['class']).includes('settings-ptable-name'), 'column 1 is the model');
    assert.deepEqual(findAll(first, 'settings-ptable-maker').map(textOf), ['Claude'], 'family on top, model under it');
    assert.equal(findAll(first, 'settings-switch').length, 0, 'the model column holds only the model');
    const last = fable.children.filter(isEl).slice(-1)[0];
    assert.ok(String(last.attrs['class']).includes('settings-ptable-switch'), 'the LAST column is the switch');
    assert.equal(findAll(last, 'settings-switch').length, 1, 'the model\'s master switch');
    const kinds = fable.children.filter(isEl).map((k) => String(k.attrs['class']).split(' ')[0]);
    assert.deepEqual(kinds, ['settings-ptable-name', 'settings-effort-chip', 'settings-effort-chip', 'settings-ptable-edge', 'settings-ptable-switch'],
      'model | efforts in the middle | switch');
    assert.equal(findAll(paid, 'settings-effort-chip').filter((ch) => /Medium|High/.test(textOf(ch))).length, 0,
      'no cell repeats an effort word');
  });

  it('a cell holds only the in/out price and IS that effort\'s toggle', () => {
    const { card } = devinCard(makeEnv());
    const paid = sectionOf(card, 'paid');
    const cells = findAll(tableRow(paid, 'Fable 5.1'), 'settings-grid-cell');
    assert.deepEqual(cells.map(textOf), ['$6\u202F/\u202F$30', '$10\u202F/\u202F$50'], 'the "$" on every price; no effort word — the header carries it');
    assert.deepEqual(cells.map((ch) => ch.attrs['aria-label']), ['medium effort models', 'high effort models']);
    assert.deepEqual(cells.map((ch) => ch.attrs['role']), ['checkbox', 'checkbox']);
    assert.equal(cells[1].attrs['title'], 'High: $10 in / $50 out per 1M tokens');
    assert.deepEqual(findAll(tableRow(paid, 'Opus 5.5'), 'settings-grid-cell').map(textOf), ['$5\u202F/\u202F$25', '$5\u202F/\u202F$25']);
  });

  it('every table row carries the swipe hint control (shown only when its prices run past the edge)', () => {
    const { card } = devinCard(makeEnv());
    const paid = sectionOf(card, 'paid');
    for (const name of ['Fable 5.1', 'Opus 5.5']) {
      const row = tableRow(paid, name);
      assert.equal(findAll(row, 'settings-ptable-more').length, 1, `${name}: the hint control exists`);
      assert.ok(!String(row.attrs['class']).includes('settings-ptable-has-more'),
        'hidden until layout measures prices past the edge (no layout in this harness)');
    }
  });

  it('free rows keep their word chips — no table, no prices', () => {
    const { card } = devinCard(makeEnv());
    const free = sectionOf(card, 'free');
    assert.equal(findAll(free, 'settings-ptable').length, 0);
    const swe = rowNamed(free, 'SWE-2');
    assert.deepEqual(findAll(swe, 'settings-effort-chip').map(textOf), ['Medium', 'High']);
  });

  it('a model missing an effort leaves that column empty; a single-price model is a plain row above the table', () => {
    const env = makeEnv();
    const payload = devinPayload();
    const w = (payload.workers as Array<Record<string, unknown>>)[0];
    (w.models as Array<Record<string, unknown>>).push(
      row('adaptive', 'Adaptive', false, [0.5, 2, 0.1]),
      row('swe-2-medium-lightning', 'SWE-2 Medium Lightning', false, [1, 5, 0.1]),
    );
    const { card } = devinCard(env, payload);
    const paid = sectionOf(card, 'paid');
    assert.deepEqual(slots(tableRow(paid, 'SWE-2 (lightning)')), ['$1\u202F/\u202F$5', ''], 'Medium priced, High left empty');
    const adaptive = rowNamed(paid, 'Adaptive');
    assert.deepEqual(findAll(adaptive, 'settings-grid-span').map(textOf), ['$0.5\u202F/\u202F$2'], 'a value, not a toggle');
    assert.equal(findAll(adaptive, 'settings-grid-cell').length, 0);
    const mystery = rowNamed(paid, 'Mystery');
    assert.deepEqual(findAll(mystery, 'settings-grid-span').map(textOf), ['Medium cost'],
      'no stated rate — the provider\'s tier word, never an invented number');
  });

  it('models on different effort scales share the table; each leaves the columns it lacks empty', () => {
    const env = makeEnv();
    const payload = devinPayload();
    const w = (payload.workers as Array<Record<string, unknown>>)[0];
    (w.models as Array<Record<string, unknown>>).push(
      row('claude-opus-5-5-max', 'Claude Opus 5.5 Max', false, [15, 75, 1.5]),
      row('gpt-5.6-minimal', 'GPT-5.6 Minimal', false, [1.25, 10, 0.1]),
      row('gpt-5.6-low', 'GPT-5.6 Low', false, [1.25, 10, 0.1]),
      row('gpt-5.6-medium', 'GPT-5.6 Medium', false, [1.25, 10, 0.1]),
      row('gpt-5.6-high', 'GPT-5.6 High', false, [2.5, 20, 0.2]),
      row('gpt-5.6-xhigh', 'GPT-5.6 Xhigh', false, [5, 40, 0.5]),
    );
    const { card } = devinCard(env, payload);
    const paid = sectionOf(card, 'paid');
    const heads = findAll(paid, 'settings-ptable-head');
    assert.equal(heads.length, 1, 'one header row for the section');
    assert.deepEqual(findAll(heads[0], 'settings-grid-label').map(textOf),
      ['Minimal', 'Low', 'Medium', 'High', 'XHigh', 'Max'], 'every effort word once, in effort order');
    assert.deepEqual(slots(tableRow(paid, 'Fable 5.1')), ['', '', '$6\u202F/\u202F$30', '$10\u202F/\u202F$50', '', '']);
    assert.deepEqual(slots(tableRow(paid, 'Opus 5.5')), ['', '', '$5\u202F/\u202F$25', '$5\u202F/\u202F$25', '', '$15\u202F/\u202F$75']);
    assert.deepEqual(slots(tableRow(paid, 'GPT-5.6')), ['$1.25\u202F/\u202F$10', '$1.25\u202F/\u202F$10', '$1.25\u202F/\u202F$10', '$2.5\u202F/\u202F$20', '$5\u202F/\u202F$40', '']);
  });

  it('a single-price model stays a plain row — no cells', () => {
    const { card } = devinCard(makeEnv());
    const mystery = rowNamed(sectionOf(card, 'paid'), 'Mystery');
    assert.equal(findAll(mystery, 'settings-grid-cell').length, 0);
    assert.ok(String(mystery.attrs['class']).includes('settings-grid-row-single'));
  });

  it('no differential pricing (every variant one price): no table — word chips and the card\'s one Price line', () => {
    const env = makeEnv();
    const payload = devinPayload();
    const w = (payload.workers as Array<Record<string, unknown>>)[0];
    w.models = [
      row('claude-opus-5-5-medium', 'Claude Opus 5.5 Medium', false, [5, 25, 0.5]),
      row('claude-opus-5-5-high', 'Claude Opus 5.5 High', false, [5, 25, 0.5]),
    ];
    const { card } = devinCard(env, payload);
    assert.equal(findAll(card, 'settings-ptable').length, 0);
    assert.deepEqual(findAll(card, 'settings-effort-chip').map(textOf), ['Medium', 'High']);
    const keys = findAll(findAll(card, 'settings-meta')[0], 'settings-meta-k').map(textOf);
    assert.ok(keys.includes('Price'), 'the single shared price is stated once, on the card');
  });

  it('the maker reads one way on every row: grey prefix on plain rows, grey line in the table', () => {
    const env = makeEnv();
    const payload = devinPayload();
    const w = (payload.workers as Array<Record<string, unknown>>)[0];
    (w.models as Array<Record<string, unknown>>).push(row('claude-sonnet-5-5', 'Claude Sonnet 5.5', false, [3, 15, 0.3]));
    const { card } = devinCard(env, payload);
    const paid = sectionOf(card, 'paid');
    const sonnet = rowNamed(paid, 'Claude · Sonnet 5.5');
    assert.deepEqual(findAll(sonnet, 'settings-m-maker').map(textOf), ['Claude · '], 'the maker is its own (grey) span');
    assert.deepEqual(findAll(tableRow(paid, 'Fable 5.1'), 'settings-ptable-maker').map(textOf), ['Claude']);
    const mystery = rowNamed(paid, 'Mystery');
    assert.equal(findAll(mystery, 'settings-m-maker').length, 0, 'no maker known, no prefix');
  });

  it('a free model with a stated $0 rate is "free", never "$0/$0"', () => {
    const api = fns(makeEnv());
    const [cli] = api.adaptSettingsSnapshot(devinPayload());
    assert.deepEqual(api.settingsDominantPrice(cli), { key: 'free', count: 2 });
  });
});
