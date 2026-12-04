/**
 * Models page display fix (2026-11-17, plans/2026-11-17-models-page-display-FINDINGS.md):
 * dotted versions in prettified names, the 1M-context suffix, the (base, variant)
 * partition of effort groups (a normal and a priority variant never share a price
 * range), the Fusion family collapsing into one block, and the price grid's
 * computed cell width. Rendered by the REAL settings source sliced from
 * public/app.js (the settings-devin-models-ui.test.ts harness: fake DOM,
 * function attributes kept callable, input run through adaptSettingsSnapshot).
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

function sliceFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `${name} not found in public/app.js`);
  const rest = src.slice(start);
  const m = /\nfunction \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

// ---------------------------------------------------------------------------
// Fake DOM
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
      for (const [dk, dv] of Object.entries(v)) rec['data-' + dk] = String(dv);
    } else if (typeof v === 'function') {
      rec[k] = v;
    } else if (k === 'style' && typeof v === 'object') {
      rec[k] = v; // a style object (grid template) stays inspectable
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
function findAll(root: FakeEl, cls: string): FakeEl[] {
  return walk(root).filter((e) => String(e.attrs['class'] ?? '').split(' ').includes(cls));
}
/** A row's model name WITHOUT the grey maker prefix ("OpenAI · "). */
function nameOf(li: FakeEl): string {
  const n = findAll(li, 'settings-m-name')[0];
  const maker = findAll(n, 'settings-m-maker').map(textOf).join('');
  return textOf(n).slice(maker.length);
}
function clickEl(el: FakeEl): void {
  const fn = el.attrs['onclick'];
  assert.equal(typeof fn, 'function', 'element carries an inline click handler');
  (fn as (ev: unknown) => void)({ stopPropagation() {} });
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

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
type St = ReturnType<typeof freshState>;

interface Api {
  adaptSettingsSnapshot: (body: unknown) => Record<string, unknown>[];
  settingsCliCard: (c: Record<string, unknown>) => FakeEl;
  settingsModelEnabled: (c: Record<string, unknown>, m: Record<string, unknown>) => boolean;
  settingsGroupState: (c: Record<string, unknown>, rows: Record<string, unknown>[]) => string;
  prettifyModelName: (n: string) => string;
  modelDisplay: (cli: string, id: string) => { maker: string; name: string; variant: string };
  splitModelEffort: (cli: string, model: string, effort: string) => { model: string; effort: string; variant: string };
}

function fns(state: St): Api {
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
    `${relativeTimeSrc}\n${splitSlice}\n${src.slice(wmStart, wmEnd)}\n${sliceFn(src, 'modelDisplay')}\n${sliceFn(src, 'prettifyModelName')}\n${slice}\n; return { settingsCliCard, settingsModelEnabled, settingsGroupState, adaptSettingsSnapshot, prettifyModelName, modelDisplay, splitModelEffort };`,
  );
  const fakePane = makeEl('div', { class: 'settings-pane' });
  (global as any).document = {
    querySelector: (s: string) => (s === '.settings-pane' ? fakePane : null),
    querySelectorAll: () => [],
  };
  return factory(
    state, makeEl, makeEl,
    async () => ({}), () => {}, () => makeEl('main', null), () => makeEl('div', null), () => [],
    () => false, () => {}, () => {}, () => {}, () => {}, () => {},
    (title: string) => makeEl('div', { class: 'empty' }, title),
  ) as unknown as Api;
}

type Row = Record<string, unknown>;
function row(id: string, label: string, price?: [number, number], tier?: string, family?: string): Row {
  return {
    id, key: 'devin/' + id, label, enabled: true, sources: ['cli-catalog'], is_default: false, free: false,
    limited_until: null, limited_source: null, toggle_keys: ['devin/' + id],
    ...(price ? { price: { input: price[0], output: price[1], cache_read: 0.1 } } : {}),
    ...(tier ? { cost_tier: tier } : {}),
    ...(family ? { family } : {}),
  };
}

function payload(models: Row[]): Record<string, unknown> {
  return {
    ok: true,
    workers: [{
      id: 'devin', name: 'devin', priority: 5, manual_only: false, enabled: true,
      status: { kind: 'ready', label: 'Ready', detail: null, until: null },
      models,
      models_total: models.length, models_enabled: models.length, models_deprecated: 0,
      models_free: 0, models_paid: models.length, models_note: '', efforts: [],
      quota: null, cooldown: null, benches: [], cost: null, price: null,
    }],
  };
}

function render(models: Row[], mutate?: (st: St) => void): { st: St; cli: Row; card: FakeEl; api: Api } {
  const st = freshState();
  const api = fns(st);
  const [cli] = api.adaptSettingsSnapshot(payload(models));
  st.settingsModels = [cli];
  st.settingsOpen.add('devin');
  mutate?.(st);
  return { st, cli, card: api.settingsCliCard(cli), api };
}

function sectionOf(card: FakeEl, id: string): FakeEl {
  const found = walk(card).filter((e) =>
    String(e.attrs['class'] ?? '').split(' ').includes('settings-section') && e.attrs['data-section'] === id);
  assert.equal(found.length, 1, `exactly one "${id}" section`);
  return found[0];
}

const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
function solRows(): Row[] {
  const out: Row[] = [];
  for (const e of EFFORTS) out.push(row('gpt-5-6-sol-' + e, 'GPT-5.6 Sol ' + e, [2, 10]));
  for (const e of EFFORTS) out.push(row('gpt-5-6-sol-' + e + '-priority', 'GPT-5.6 Sol ' + e + ' Priority', [4, 20]));
  return out;
}
const SEP = ' / ';

// ---------------------------------------------------------------------------
// Edit A — dotted versions
// ---------------------------------------------------------------------------

describe('prettifyModelName: dashed version digits become dotted versions', () => {
  const api = fns(freshState());
  const cases: Array<[string, string]> = [
    ['gpt-5-6-sol', 'GPT-5.6 Sol'],
    ['gpt-6-1-terra', 'GPT-6.1 Terra'],
    ['gemini-3-8-flash', 'Gemini 3.8 Flash'],
    ['glm-5-3', 'GLM 5.3'],
    ['swe-1-7', 'SWE-1.7'],
    ['kimi-k2-6', 'Kimi K2.6'],
    ['nemotron-3-5-super', 'Nemotron 3.5 Super'],
    ['deepseek-v4-1-flash', 'DeepSeek V4.1 Flash'],
    ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
  ];
  for (const [id, want] of cases) {
    it(`${id} -> ${want}`, () => assert.equal(api.prettifyModelName(id), want));
  }
  it('a dated build id is not read as a version', () => {
    const out = api.prettifyModelName('gpt-4o-2024-08-06');
    assert.ok(!out.includes('08.06'), out);
    assert.ok(!out.includes('2024.08'), out);
    assert.ok(!api.prettifyModelName('qwen3.5-plus-02-15').includes('02.15'), 'a month-day pair is not a version');
    // No leading zero, so only the date guard (a 3+ digit token just before the run) stops it.
    assert.ok(!api.prettifyModelName('gpt-4o-2024-11-20').includes('11.20'), 'a dated build after a year token is not a version');
  });
  it('3+ digit tokens never join a run', () => {
    const out = api.prettifyModelName('claude-3-5-sonnet-20241022');
    assert.ok(out.includes('3.5'), out);
    assert.ok(out.includes('20241022') && !out.includes('.20241022') && !out.includes('2024.'), out);
    const out2 = api.prettifyModelName('gpt-4-1106-preview');
    assert.ok(out2.includes('1106') && !out2.includes('4.1106'), out2);
  });
});

// ---------------------------------------------------------------------------
// Edit B — a trailing -1m is the 1M-context variant
// ---------------------------------------------------------------------------

describe('modelDisplay: a trailing -1m token is the 1M-context variant', () => {
  const api = fns(freshState());
  it('glm-5-2-1m', () => {
    const d = api.modelDisplay('devin', 'glm-5-2-1m');
    assert.equal(d.name, 'GLM 5.2');
    assert.equal(d.variant, '1M context');
  });
  it('claude-opus-4-6-thinking-1m reads Opus 4.6, "1M context, thinking"', () => {
    const d = api.modelDisplay('devin', 'claude-opus-4-6-thinking-1m');
    assert.equal(d.name, 'Opus 4.6');
    assert.equal(d.variant, '1M context, thinking');
  });
  it('the bracket form is unchanged', () => {
    const d = api.modelDisplay('zclaude', 'glm-5.3[1m]');
    assert.equal(d.variant, '1M context');
  });
});

describe('modelDisplay: Claude names with an optional minor and either word order', () => {
  const api = fns(freshState());
  it('claude-opus-5 -> Opus 5 (no minor)', () => {
    const d = api.modelDisplay('devin', 'claude-opus-5');
    assert.deepEqual([d.maker, d.name, d.variant], ['Claude', 'Opus 5', '']);
  });
  it('claude-5-fable -> Fable 5 (version first)', () => {
    const d = api.modelDisplay('claude', 'claude-5-fable');
    assert.equal(d.name, 'Fable 5');
    assert.equal(api.modelDisplay('agy', 'claude-5-fable').maker, 'Claude', 'maker is Claude where it is shown');
  });
  it('minor and thinking/1M still work in both orders', () => {
    assert.equal(api.modelDisplay('devin', 'claude-5-2-fable').name, 'Fable 5.2');
    const d = api.modelDisplay('devin', 'claude-opus-5-thinking-1m');
    assert.deepEqual([d.name, d.variant], ['Opus 5', '1M context, thinking']);
    assert.equal(api.modelDisplay('devin', 'claude-opus-5-5').name, 'Opus 5.5');
  });
  it('a dated id is not eaten as a minor', () => {
    assert.ok(!api.modelDisplay('devin', 'claude-opus-4-20250514').name.includes('4.2025'));
  });
});

describe('grouped-row chips: effort order, casing, own line when priced', () => {
  it('chips sort none..max, read "XHigh", and a priced row keeps them on their own line', () => {
    const rows: Row[] = [];
    for (const e of ['medium', 'none', 'low', 'high', 'xhigh', 'max']) rows.push(row('gpt-5-6-sol-' + e, 'x', [2, 10]));
    for (const e of ['high', 'low']) rows.push(row('swe-2-' + e + '-lightning', 'x', [1, 4]));
    const { card } = render(rows);
    const sec = sectionOf(card, 'live');
    const sol = findAll(sec, 'settings-model').find((li) => nameOf(li) === 'GPT-5.6 Sol')!;
    assert.deepEqual(findAll(sol, 'settings-effort-chip').map(textOf), ['None', 'Low', 'Medium', 'High', 'XHigh', 'Max']);
    const swe = findAll(sec, 'settings-model').find((li) => nameOf(li) === 'SWE-2 (lightning)')!;
    assert.deepEqual(findAll(swe, 'settings-effort-chip').map(textOf), ['Low', 'High']);
    assert.ok(String(swe.attrs['class']).split(' ').includes('settings-model-chips'), 'two chips, but priced: own line');
    assert.ok(String(sol.attrs['class']).split(' ').includes('settings-model-chips'));
  });
});

// ---------------------------------------------------------------------------
// Edit C — partition by (base, variant)
// ---------------------------------------------------------------------------

describe('effort groups are partitioned by variant', () => {
  it('normal and priority variants of one model are TWO rows, each with its one price, no range', () => {
    const { card } = render(solRows());
    const sec = sectionOf(card, 'live');
    const rows = findAll(sec, 'settings-model');
    const names = rows.map(nameOf);
    assert.deepEqual([...names].sort(), ['GPT-5.6 Sol', 'GPT-5.6 Sol (priority)'].sort(), names.join(' | '));
    const priceOf = (nm: string) => textOf(findAll(
      rows.find((li) => nameOf(li) === nm)!, 'settings-price-tag')[0]);
    assert.equal(priceOf('GPT-5.6 Sol'), '$2' + SEP + '$10');
    assert.equal(priceOf('GPT-5.6 Sol (priority)'), '$4' + SEP + '$20');
    assert.ok(!textOf(sec).includes('–'), 'no min-max range anywhere in the section');
    assert.equal(findAll(sec, 'settings-effort-chips').length, 2);
    for (const chips of findAll(sec, 'settings-effort-chips')) assert.equal(findAll(chips, 'settings-effort-chip').length, 6);
  });

  it('a lightning variant is its own row beside the plain one', () => {
    const { card } = render([
      row('swe-2-low', 'SWE-2 Low', [0.5, 2]), row('swe-2-high', 'SWE-2 High', [0.5, 2]),
      row('swe-2-low-lightning', 'SWE-2 Low Lightning', [1, 4]), row('swe-2-high-lightning', 'SWE-2 High Lightning', [1, 4]),
    ]);
    const names = findAll(sectionOf(card, 'live'), 'settings-model').map(nameOf).sort();
    assert.deepEqual(names, ['SWE-2', 'SWE-2 (lightning)']);
  });

  it('glm-5-2-1m and glm-5-2-max-1m share ONE "GLM 5.2 (1M context)" row; plain glm-5-2 is another', () => {
    const { card } = render([
      row('glm-5-2-1m', 'GLM 5.2 1M', [1, 3]), row('glm-5-2-max-1m', 'GLM 5.2 Max 1M', [1, 3]),
      row('glm-5-2-low', 'GLM 5.2 Low', [1, 3]), row('glm-5-2-high', 'GLM 5.2 High', [1, 3]),
    ]);
    const sec = sectionOf(card, 'live');
    const names = findAll(sec, 'settings-model').map(nameOf).sort();
    assert.deepEqual(names, ['GLM 5.2', 'GLM 5.2 (1M context)']);
    const oneM = findAll(sec, 'settings-model').find((li) => nameOf(li) === 'GLM 5.2 (1M context)')!;
    assert.deepEqual(findAll(oneM, 'settings-effort-chip').map(textOf), ['Max'], 'a member without an effort word adds no chip');
  });

  it('per-effort price differences inside one (base, variant) still form the price grid', () => {
    const { card } = render([
      row('claude-fable-5-1-medium', 'Claude Fable 5.1 Medium', [6, 30]),
      row('claude-fable-5-1-high', 'Claude Fable 5.1 High', [10, 50]),
    ]);
    const sec = sectionOf(card, 'live');
    assert.equal(findAll(sec, 'settings-ptable').length, 1);
  });
});

// ---------------------------------------------------------------------------
// Edit E — the grid template uses the widest computed cell
// ---------------------------------------------------------------------------

describe('price grid cell track', () => {
  it('the row template sizes cells from the widest price text', () => {
    const { card } = render([
      row('claude-fable-5-1-medium', 'Claude Fable 5.1 Medium', [6, 30]),
      row('claude-fable-5-1-high', 'Claude Fable 5.1 High', [10, 50]),
    ]);
    const table = findAll(sectionOf(card, 'live'), 'settings-ptable')[0];
    const head = findAll(table, 'settings-ptable-head')[0];
    const tpl = String((head.attrs['style'] as Record<string, string>).gridTemplateColumns);
    const widest = ('$10' + SEP + '$50').length;
    assert.ok(tpl.includes(`max(var(--pt-cell), calc(${widest}ch + 10px))`), tpl);
    const rowTpl = String((findAll(table, 'settings-grid-row')[0].attrs['style'] as Record<string, string>).gridTemplateColumns);
    assert.equal(rowTpl, tpl, 'every row shares the one template');
  });
});

// ---------------------------------------------------------------------------
// Edit D — the Fusion family
// ---------------------------------------------------------------------------

function fusionRows(n: number): Row[] {
  const out: Row[] = [];
  for (let i = 0; i < n; i++) {
    out.push(row(`fusion-model-${i}-medium-sidekick-swe-2-medium`,
      `Fusion (Model ${i} Medium + SWE-2 Medium)`, undefined, i % 2 === 0 ? 'High cost' : 'Med cost', 'Fusion'));
  }
  return out;
}

describe('Fusion rows collapse into one block', () => {
  const plain = (): Row[] => [row('swe-2-low', 'SWE-2 Low', [0.5, 2]), row('swe-2-high', 'SWE-2 High', [0.5, 2]),
    row('gpt-5-6-sol-low', 'GPT-5.6 Sol Low', [2, 10]), row('gpt-5-6-sol-high', 'GPT-5.6 Sol High', [2, 10])];

  it('never appear as plain rows; one collapsed block states the count and tiers', () => {
    const { card } = render([...plain(), ...fusionRows(60)]);
    const sec = sectionOf(card, 'live');
    const blocks = findAll(sec, 'settings-family-block');
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].attrs['data-family-block'], 'Fusion');
    const head = textOf(blocks[0]);
    assert.ok(head.includes('Fusion') && head.includes('60'), head);
    assert.ok(head.includes('High cost, Med cost'), head);
    assert.ok(head.includes('Each pairs a main model with a helper model'), head);
    assert.equal(findAll(blocks[0], 'settings-model').length, 0, 'collapsed by default');
    const toggle = findAll(blocks[0], 'settings-family-toggle')[0];
    assert.equal(toggle.attrs['aria-expanded'], 'false');
    const inBlock = new Set(walk(blocks[0]));
    const outside = findAll(sec, 'settings-model').filter((li) => !inBlock.has(li));
    const names = outside.map(nameOf);
    assert.deepEqual([...names].sort(), ['GPT-5.6 Sol', 'SWE-2']);
    assert.ok(!textOf(findAll(sec, 'settings-models')[0]).includes('Fusion'), 'no Fusion label leaks into the plain list');
    assert.equal(textOf(findAll(sec, 'settings-section-count')[0]), '64', 'the section total still counts Fusion');
  });

  it('open: one page of cleaned names with the cost tier tag and a pager', () => {
    const { card } = render([...plain(), ...fusionRows(60)], (st) => st.settingsSectionOpen.set('devin:live-fusion', true));
    const block = findAll(sectionOf(card, 'live'), 'settings-family-block')[0];
    const rows = findAll(block, 'settings-model');
    assert.equal(rows.length, 25);
    // The tier rides the always-visible price tag: the phone layout hides plain facts.
    assert.equal(textOf(findAll(rows[0], 'settings-price-tag')[0]), 'High cost');
    assert.equal(findAll(rows[0], 'settings-m-fact').length, 0);
    assert.equal(findAll(block, 'settings-pager').length, 1);
    assert.ok(textOf(findAll(block, 'settings-pager-range')[0]).includes('of 60'));
  });

  it('the knob flips every Fusion row at once', () => {
    const { card, cli, api } = render([...plain(), ...fusionRows(30)]);
    const block = findAll(sectionOf(card, 'live'), 'settings-family-block')[0];
    const knob = findAll(block, 'settings-group-toggle')[0];
    assert.equal(knob.attrs['aria-checked'], 'true');
    clickEl(knob);
    const models = cli.models as Row[];
    const fusion = models.filter((m) => m.family === 'Fusion');
    assert.equal(fusion.length, 30);
    assert.ok(fusion.every((m) => m.enabled === false));
    assert.ok(models.filter((m) => m.family !== 'Fusion').every((m) => m.enabled === true), 'other rows untouched');
    assert.equal(api.settingsGroupState(cli, fusion), 'none');
  });

  it('search: matches render the block open with only the matches; no match omits it', () => {
    const hit = render([...plain(), ...fusionRows(60)], (st) => { st.settingsQuery = 'model 7 '; });
    const block = findAll(sectionOf(hit.card, 'live'), 'settings-family-block')[0];
    assert.ok(block, 'block present');
    assert.equal(findAll(block, 'settings-family-toggle')[0].attrs['aria-expanded'], 'true');
    assert.deepEqual(findAll(block, 'settings-m-name').map(textOf), ['Model 7 Medium + SWE-2 Medium']);
    const miss = render([...plain(), ...fusionRows(60)], (st) => { st.settingsQuery = 'sol'; });
    assert.equal(findAll(sectionOf(miss.card, 'live'), 'settings-family-block').length, 0);
  });
});
