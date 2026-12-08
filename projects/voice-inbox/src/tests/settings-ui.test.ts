/**
 * Settings & Models page tests (WP3, 2026-10-24): the adaptive master-detail
 * settings UI executed in a fake-DOM sandbox with real functions sliced from
 * public/app.js (the pattern-renderers.test.ts / answer-provenance.test.ts idiom).
 *
 * Tests the real source — never a hand copy — by extracting the settings block
 * between its section comment and the Desktop split section, then running it
 * through new Function() with stubbed h()/svgEl/api/state and asserting on the
 * FakeEl tree.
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

/** Extract [startNeedle .. endNeedle) — an explicit boundary, not sliceFn's
 *  `\nfunction` heuristic. */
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
// Fake DOM (the pattern-renderers.test.ts FakeEl idiom)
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
  focus: () => void;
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
    focus: () => {},
    value: '',
    hidden: false,
    querySelector: () => null,
  };
  return el;
}
const makeH = () => makeEl;

function svgStub(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  return makeEl(tag, attrs, ...children);
}

function isEl(x: unknown): x is FakeEl {
  return !!x && typeof x === 'object' && typeof (x as FakeEl).tag === 'string';
}

/** Every element in the tree, depth-first. */
function walk(el: FakeEl): FakeEl[] {
  const out: FakeEl[] = [el];
  for (const c of el.children) if (isEl(c)) out.push(...walk(c));
  return out;
}

/** All text under a node, joined. */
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

// ---------------------------------------------------------------------------
// Test fixtures matching the mock's real inventory
// ---------------------------------------------------------------------------

const CLI_DATA = [
  { id: 'agy', name: 'agy', sub: 'Antigravity · Gemini', status: 'cooling', statusText: 'Cooling',
    cooling: '5m', limited: { until: 'today 17:27', reason: 'no output 2 minutes after start' },
    quota: { at: '14 hours ago', stale: true, windows: [
      { label: 'Weekly', pct: 100, resets: 'today 09:20 — passed' },
      { label: '5-hour', pct: 0, resets: null } ] },
    cost: { usd: 30.69, tokens: '227.9M', runs: 62 },
    models: [
      { id: 'gemini-3.8-flash-high', name: 'gemini-3.8-flash-high', key: 'agy/gemini-3.8-flash-high', enabled: true, def: true, price: [0.75, 3.75] },
      { id: 'gemini-3.8-flash-medium', name: 'gemini-3.8-flash-medium', key: 'agy/gemini-3.8-flash-medium', enabled: true, price: [0.75, 3.75] },
      { id: 'gemini-3.7-flash-low', name: 'gemini-3.7-flash-low', key: 'agy/gemini-3.7-flash-low', enabled: true, price: [0.75, 3.75] },
    ] },
  { id: 'codex', name: 'codex', sub: 'Codex CLI', status: 'manual', statusText: 'Only when picked',
    quota: null,
    models: [
      { id: 'gpt-5.6-terra', name: 'gpt-5.6-terra', key: 'codex/gpt-5.6-terra', enabled: true, def: true },
      { id: 'CLI default', name: 'CLI default', key: 'codex/CLI default', enabled: true, quiet: true },
    ] },
  { id: 'devin', name: 'devin', sub: 'Devin', status: 'ok', statusText: 'Ready',
    quota: null,
    models: [
      { id: 'swe-2-max', name: 'swe-2-max', key: 'devin/swe-2-max', enabled: true, def: true },
      { id: 'swe-2', name: 'swe-2', key: 'devin/swe-2', enabled: true },
    ] },
];

/** A REAL server-shaped snapshot body — the shape buildSettingsModelsSnapshot
 *  (src/settings-models.ts) sends: { ok, generated_at, summary, workers }, each
 *  worker row carrying models_note/status.kind/cooldown.until/quota/cost/price
 *  and models[] each with `key` ("<cli>/<model>"). Times are relative to now so
 *  the adapter's client-side relative formatting always has a live value. */
function serverSettingsSnapshot() {
  const cooldownUntil = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const measuredAt = new Date(Date.now() - 14 * 60 * 60 * 1000).toISOString();
  const resetsAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  return {
    ok: true,
    generated_at: new Date().toISOString(),
    summary: { clis_total: 2, clis_enabled: 2, models_total: 2, models_enabled: 2, all_on: true },
    workers: [
      { id: 'agy', name: 'agy', priority: 1, manual_only: false, enabled: true,
        status: { kind: 'out-of-quota', label: 'Out of quota', detail: '100% used', until: cooldownUntil },
        models_note: '2 declared in config.yaml',
        models_total: 2, models_enabled: 2,
        cooldown: { until: cooldownUntil, classification: 'quota-exhausted',
                    reason: '[quota-exhausted] 5h window is spent' },
        quota: { available: true, source: 'provider-api', confidence: 'measured',
                 measured_at: measuredAt, age_ms: 14 * 60 * 60 * 1000, stale: true,
                 windows: [
                   { minutes: 300, label: '5h', used_pct: 100, resets_at: null },
                   { minutes: 10080, label: '7d', used_pct: 40.1, resets_at: resetsAt },
                 ],
                 note: null },
        cost: { window_days: 7, runs: 62, tokens: 227900000, est_usd: 30.69, unpriced_runs: 0 },
        price: { input: 0.75, output: 3.75, cache_read: null, models: 2, models_total: 2 },
        models: [
          { id: 'gemini-3.8-flash-high', key: 'agy/gemini-3.8-flash-high', label: 'gemini-3.8-flash-high',
            enabled: true, sources: ['declared'], is_default: true, free: false, limited_until: null },
          { id: 'gemini-3.8-flash-medium', key: 'agy/gemini-3.8-flash-medium', label: 'gemini-3.8-flash-medium',
            enabled: true, sources: ['declared'], is_default: false, free: false, limited_until: null },
        ] },
      { id: 'codex', name: 'codex', priority: 8, manual_only: true, enabled: true,
        status: { kind: 'manual-only', label: 'Only when picked', detail: null, until: null },
        models_note: 'no model list — the CLI default is used',
        models_total: 0, models_enabled: 0,
        cooldown: null,
        quota: { available: false, source: null, confidence: null, measured_at: null,
                 age_ms: null, stale: true, windows: [], note: null },
        cost: null, price: null, models: [] },
    ],
  };
}

/** The three Models facet selections, all empty = the view exactly as today. */
function emptyFacets(): Record<'assistant' | 'family' | 'provider', Set<string>> {
  return { assistant: new Set(), family: new Set(), provider: new Set() };
}

function freshState() {
  return {
    settingsModels: null as Record<string, unknown>[] | null,
    settingsError: null,
    settingsOpen: new Set(),
    settingsSectionOpen: new Map(),
    settingsSectionPage: new Map(),
    settingsSubview: 'index',
    settingsQuery: '',
    settingsOnlyOff: false,
    settingsFacets: emptyFacets(),   // committed facet filter (M2)
    settingsFacetDraft: null as ReturnType<typeof emptyFacets> | null, // the open Filters sheet's transient pick
    settingsFacetQuery: '',          // the Filters sheet's chip-list search
    view: 'settings',
    offline: false,
  };
}

interface Env {
  state: ReturnType<typeof freshState>;
  apiCalls: Array<{ path: string; method: string; body: unknown }>;
  apiError: Error | null;
  notices: string[];
  renderCalls: number;
  sheetCloses: number;
  settingsSnapshotBody: unknown;
  patchSnapshotBody: unknown;
}

function makeEnv(): Env {
  return { state: freshState(), apiCalls: [], apiError: null, notices: [], renderCalls: 0, sheetCloses: 0, settingsSnapshotBody: null, patchSnapshotBody: null };
}

interface SettingsApi {
  SETTINGS_SECTIONS: Array<{ id: string; name: string }>;
  settingsSectionName: (id: string) => string;
  settingsCliEnabled: (c: Record<string, unknown>) => boolean;
  settingsModelEnabled: (c: Record<string, unknown>, m: Record<string, unknown>) => boolean;
  settingsAnyOff: () => boolean;
  settingsFilterClis: (clis: Record<string, unknown>[]) => Record<string, unknown>[];
  settingsCliMatches: (c: Record<string, unknown>, q: string) => boolean;
  settingsSummary: () => FakeEl | null;
  settingsSummaryParts: (clis: Record<string, unknown>[]) => { cliOn: number; cliCount: number; modelOn: number; modelCount: number; offCount: number; modelOff: number };
  settingsCliCard: (c: Record<string, unknown>) => FakeEl;
  settingsStatusChip: (c: Record<string, unknown>) => FakeEl;
  settingsToggleCli: (c: Record<string, unknown>) => Promise<void>;
  settingsToggleModel: (c: Record<string, unknown>, m: Record<string, unknown>) => Promise<void>;
  settingsPatch: (toggles: unknown, rollback: (() => void) | null) => Promise<void>;
  settingsToggleModelGroup: (c: Record<string, unknown>, rows: Record<string, unknown>[]) => Promise<void>;
  settingsResetAll: () => void;
  settingsDominantPrice: (c: Record<string, unknown>) => { key: string; count: number } | null;
  settingsPriceLabel: (key: string) => string;
  settingsModelFact: (m: Record<string, unknown>, dom: { key: string; count: number } | null) => string;
  adaptSettingsSnapshot: (body: unknown) => Record<string, unknown>[];
  loadSettings: () => Promise<void>;
  // MV1 (2026-11-12) — M1 effort grouping + M2 facet filter exports.
  settingsModelGroups: (c: Record<string, unknown>, rows: Record<string, unknown>[]) =>
    Array<{ base: string; members: Record<string, unknown>[] }>;
  settingsEffortMembers: (c: Record<string, unknown>, group: { members: Record<string, unknown>[] }, effort: string) =>
    Record<string, unknown>[];
  settingsProviderFacet: (cli: string, baseId: string) => string | null;
  settingsFacetValues: (clis: Record<string, unknown>[] | null) =>
    Record<'assistant' | 'family' | 'provider', Array<{ value: string; count: number }>>;
  settingsModelFacetsOk: (c: Record<string, unknown>, m: Record<string, unknown>, sel?: Record<string, Set<string>>) => boolean;
  settingsFacetFilterClis: (clis: Record<string, unknown>[]) => Record<string, unknown>[];
  settingsFacetsActiveCount: () => number;
  settingsResetFacets: () => void;
  settingsModelsPane: () => FakeEl;
  openSettingsFacetSheet: () => void;
  __sheetEl: () => FakeEl | null;
  __sheetBody: () => FakeEl | null;
}

function settingsFns(env: Env): SettingsApi {
  const src = appSrc();
  const slice = sliceFrom(src, '// Settings & Models view (WP3, 2026-10-24)',
    '// Desktop master-detail split (UI redesign phase 2)', 'settings block');
  // adaptSettingsSnapshot calls relativeTime(), which lives BEFORE the settings
  // slice — extract its definition and splice it into the evaluated source.
  const relativeTimeSrc = sliceFrom(src, 'function relativeTime(iso) {', '\n}\n', 'relativeTime') + '\n}\n';
  // WP-B (2026-11-08): settingsModelRow/RetiredRow reference SUFFIX_EFFORT_CLIS
  // and splitModelEffort — extract their declarations (adjacent in source).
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

  // Every free identifier in the slice that is NOT defined within the slice
  // must be passed as a factory parameter — else new Function throws
  // ReferenceError and kills every subtest (2026-10-02 harness rule).
  // Note: 'document' is NOT a parameter — the extracted code uses global document.
  // We set global.document before calling the factory.
  // MV1 (2026-11-12): the Filters sheet rides the app's shared sheet vars
  // (sheetEl/scrimEl/sheetTrigger) + closeSheet/armSheetKeyboard — all declared
  // OUTSIDE the settings slice, so they arrive as params. The M1/M2 exports use
  // typeof guards so a pre-implementation red run fails per-test (undefined)
  // instead of killing the whole sandbox at construction.
  const guard = (name: string) => `typeof ${name} !== 'undefined' ? ${name} : undefined`;
  const factory = new Function(
    'state', 'h', 'svgEl', 'api', 'showNotice', 'viewRoot', 'backBar',
    'topNavActions', 'isSplitViewport', 'stopPolling', 'stopLiveWatch',
    'disconnectStream', 'stopAllAudio', 'focusViewHeading', 'emptyBlock',
    'sheetEl', 'scrimEl', 'sheetTrigger', 'closeSheet', 'armSheetKeyboard',
    `${relativeTimeSrc}\n${splitSlice}\n${workerModelSlice}\n${modelDisplaySlice}\n${prettifySlice}\n${slice}\n; return { SETTINGS_SECTIONS, settingsSectionName, settingsCliEnabled, settingsModelEnabled, settingsAnyOff, settingsFilterClis, settingsCliMatches, settingsSummary, settingsCliCard, settingsStatusChip, settingsToggleCli, settingsToggleModel, settingsPatch, settingsResetAll, settingsDominantPrice, settingsPriceLabel, settingsModelFact, adaptSettingsSnapshot, loadSettings,`
    + ` settingsToggleModelGroup, settingsModelGroups: ${guard('settingsModelGroups')}, settingsEffortMembers: ${guard('settingsEffortMembers')},`
    + ` settingsProviderFacet: ${guard('settingsProviderFacet')}, settingsFacetValues: ${guard('settingsFacetValues')},`
    + ` settingsModelFacetsOk: ${guard('settingsModelFacetsOk')}, settingsFacetFilterClis: ${guard('settingsFacetFilterClis')},`
    + ` settingsFacetsActiveCount: ${guard('settingsFacetsActiveCount')}, settingsResetFacets: ${guard('settingsResetFacets')},`
    + ` settingsModelsPane: ${guard('settingsModelsPane')}, openSettingsFacetSheet: ${guard('openSettingsFacetSheet')},`
    + ` __sheetEl: () => sheetEl, __sheetBody: () => (typeof settingsFacetSheetBodyEl !== 'undefined' ? settingsFacetSheetBodyEl : null) };`
  );

  const fakePane = makeEl('div', { class: 'settings-pane' });
  const fakeBody = makeEl('body', null);
  const fakeDocument: { querySelector: (s: string) => FakeEl | null; querySelectorAll: (s: string) => FakeEl[]; body: FakeEl; activeElement: unknown } = {
    querySelector: (s: string) => s === '.settings-pane' ? fakePane : null,
    querySelectorAll: () => [],
    body: fakeBody,
    activeElement: null,
  };

  // Set global document for the extracted code (which uses global document)
  global.document = fakeDocument as any;

  return factory(
    env.state,
    makeH(),
    svgStub,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (path: string, opts: Record<string, unknown> = {}): Promise<any> => {
      // Record the call before throwing, so tests can verify PATCH was attempted
      env.apiCalls.push({ path, method: opts.method || 'GET', body: opts.body } as { path: string; method: string; body: unknown });
      if (env.apiError) throw env.apiError;
      // GET /settings/models returns a real server-shaped snapshot so loadSettings
      // exercises the adapter (break #1: body.models was the old key).
      if (path === '/settings/models' && (opts.method || 'GET') === 'GET') {
        return env.settingsSnapshotBody ?? { ok: true, summary: {}, workers: [] };
      }
      // PATCH /settings/models returns a real server-shaped snapshot so settingsPatch
      // adopts it (break #3: the response snapshot was never adapted).
      if (path === '/settings/models' && opts.method === 'PATCH') {
        return env.patchSnapshotBody ?? { ok: true, changed: [], workers: [] };
      }
      // @ts-ignore - mock return type varies by call site
      return {};
    },
    (msg: unknown) => { env.notices.push(String(msg)); },
    () => makeEl('main', { id: 'view-root' }, 'VIEW-ROOT'),
    (title: string, label: string, onBack: () => void, rightSlot: unknown) =>
      makeEl('div', { class: 'topbar' }, 'BACKBAR:' + title),
    () => [], // topNavActions
    () => false, // isSplitViewport — phone layout in tests
    () => {}, // stopPolling
    () => {}, // stopLiveWatch
    () => {}, // disconnectStream
    () => {}, // stopAllAudio
    () => {}, // focusViewHeading
    (title: string, hint: string) => makeEl('div', { class: 'empty' }, title, hint), // emptyBlock
    null as unknown as FakeEl | null,  // sheetEl — assigned by openSettingsFacetSheet
    null as unknown as FakeEl | null,  // scrimEl
    null as unknown as FakeEl | null,  // sheetTrigger
    () => { env.sheetCloses++; },      // closeSheet — the app's real one removes the DOM
    () => {},                          // armSheetKeyboard — keyboard wiring, not under test
  ) as unknown as SettingsApi;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Settings view (WP3)', () => {
   it('pins the SETTINGS_SECTIONS: Models built-first, the other seven coming later', () => {
    const api = settingsFns(makeEnv());
    assert.deepEqual(api.SETTINGS_SECTIONS.map((s) => s.id),
      ['models', 'passwords', 'voice', 'notifications', 'connections', 'data', 'assistant', 'about', 'health']);
    assert.equal(api.SETTINGS_SECTIONS[0].name, 'Models');
    assert.equal(api.SETTINGS_SECTIONS[0].id, 'models');
  });

  it('settingsSectionName maps ids to human titles', () => {
    const api = settingsFns(makeEnv());
    assert.equal(api.settingsSectionName('models'), 'Models');
    assert.equal(api.settingsSectionName('voice'), 'Voice');
    assert.equal(api.settingsSectionName('about'), 'About');
    assert.equal(api.settingsSectionName('bogus'), 'Settings');
  });

  it('settingsSummaryParts counts enabled CLIs and models', () => {
    const { settingsSummaryParts } = settingsFns(makeEnv());
    // Slice is not directly returned — test via the summary line text.
  });

  it('settingsSummary renders "All N on · M models" when everything is on', () => {
    const env = makeEnv();
    const { settingsSummary } = settingsFns(env);
    env.state.settingsModels = CLI_DATA as Record<string, unknown>[];
    const node = settingsSummary();
    assert.ok(node, 'a loaded roster renders a summary');
    const text = textOf(node);
    assert.match(text, /^All 3 on · 7 models$/, 'one short sentence — no "of", no technical noun');
  });

  it('settingsSummary shows "off" counts when something is disabled', () => {
    const env = makeEnv();
    const { settingsSummary } = settingsFns(env);
    env.state.settingsModels = JSON.parse(JSON.stringify(CLI_DATA)) as Record<string, unknown>[];
    env.state.settingsModels![0].enabled = false; // agy off (3 models)
    (env.state.settingsModels![2].models as Record<string, unknown>[])[0].enabled = false; // devin/swe-2-max off (1 model)
    const node = settingsSummary();
    assert.ok(node, 'a loaded roster renders a summary');
    const text = textOf(node);
    // agy off → 2 of 3 assistants on; agy's 3 + devin's 1 = 4 models off.
    assert.match(text, /2 of 3 on/);
    assert.match(text, /1 assistant and 4 models off/);
    assert.doesNotMatch(text, /3 of 7 models/, 'the model on-fraction is retired copy');
    assert.doesNotMatch(text, /CLI/, 'plain-language register — never the technical noun');
  });

  it('settingsSummary handles null/empty models gracefully', () => {
    const env = makeEnv();
    const { settingsSummary } = settingsFns(env);
    env.state.settingsModels = null;
    assert.equal(settingsSummary(), null, 'no data yet → the summary is omitted entirely');
    env.state.settingsModels = [];
    assert.equal(settingsSummary(), null, 'an empty roster says nothing either');
  });

  it('settingsCliEnabled reads the enabled flag, defaulting to true', () => {
    const { settingsCliEnabled } = settingsFns(makeEnv());
    assert.equal(settingsCliEnabled({ id: 'x', enabled: true }), true);
    assert.equal(settingsCliEnabled({ id: 'x', enabled: false }), false);
    assert.equal(settingsCliEnabled({ id: 'x' }), true, 'absent enabled defaults to on');
  });

  it('settingsModelEnabled is false when the CLI is off even if the model is on', () => {
    const { settingsModelEnabled } = settingsFns(makeEnv());
    const cli = { enabled: false };
    const model = { enabled: true };
    assert.equal(settingsModelEnabled(cli, model), false, 'CLI off silences all its models');
  });

  it('settingsAnyOff detects disabled CLIs and models', () => {
    const env = makeEnv();
    const { settingsAnyOff } = settingsFns(env);
    env.state.settingsModels = JSON.parse(JSON.stringify(CLI_DATA)) as Record<string, unknown>[];
    assert.equal(settingsAnyOff(), false, 'all on → no off items');
    (env.state.settingsModels![2].models as Record<string, unknown>[])[0].enabled = false;
    assert.equal(settingsAnyOff(), true, 'a model off → anyOff');
    env.state.settingsModels!.forEach((c: any) => c.enabled = true);
    env.state.settingsModels![0].enabled = false;
    assert.equal(settingsAnyOff(), true, 'a CLI off → anyOff');
  });

  it('settingsFilterClis hides CLI-off rows when onlyOff is active', () => {
    const env = makeEnv();
    const { settingsFilterClis, settingsAnyOff } = settingsFns(env);
    env.state.settingsModels = JSON.parse(JSON.stringify(CLI_DATA)) as Record<string, unknown>[];
    (env.state.settingsModels![2].models as Record<string, unknown>[])[1].enabled = false; // devin/swe-2 off
    env.state.settingsOnlyOff = true;
    // agy is on, codex is on, devin has one model off
    const filtered = settingsFilterClis(env.state.settingsModels!);
    assert.equal(filtered.length, 1, 'only devin (which has a model off)');
    assert.equal(filtered[0].id, 'devin');
    assert.equal(settingsAnyOff(), true, 'devin still has a model off');
  });

  it('settingsFilterClis returns all clis when onlyOff is false', () => {
    const env = makeEnv();
    const { settingsFilterClis } = settingsFns(env);
    env.state.settingsModels = JSON.parse(JSON.stringify(CLI_DATA)) as Record<string, unknown>[];
    env.state.settingsOnlyOff = false;
    assert.equal(settingsFilterClis(env.state.settingsModels!).length, 3);
  });

  it('settingsCliMatches matches name, sub, and model names', () => {
    const { settingsCliMatches } = settingsFns(makeEnv());
    const cli = { name: 'agy', sub: 'Antigravity · Gemini', models: [{ name: 'gemini-3.8-flash-high' }] };
    assert.equal(settingsCliMatches(cli, 'antigravity'), true, 'matches sub');
    assert.equal(settingsCliMatches(cli, 'gemini'), true, 'matches model name');
    assert.equal(settingsCliMatches(cli, 'xyz'), false, 'no match');
  });

  it('settingsCliCard renders name, status dot + word, model count, toggle, and chevron', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = JSON.parse(JSON.stringify(CLI_DATA[0]));
    const card = settingsCliCard(cli);
    assert.ok(card, 'card renders');

    const names = findAll(card, 'settings-cli-name');
    assert.equal(names.length, 1);
    assert.match(textOf(names[0]), /agy/);

    // Phone shape: a colour dot beside the name + the status word in the meta
    // line — never the uppercase chip.
    const dots = findAll(card, 'settings-cli-dot');
    assert.equal(dots.length, 1, 'one status dot on the collapsed line');
    assert.ok(findAll(card, 'settings-dot-cooling').length === 1, 'dot tone follows c.status');
    const words = findAll(card, 'settings-cli-status-word');
    assert.equal(words.length >= 1, true, 'a status word renders');
    assert.equal(textOf(words[0]), 'Back in 5m', 'cooling reads as a real time');
    assert.equal(findAll(card, 'settings-chip').length, 0, 'no uppercase chip on phone');

    const line2 = findAll(card, 'settings-cli-line2');
    assert.equal(line2.length, 1, 'one quiet meta line');
    assert.match(textOf(line2[0]), /3 models/, 'the meta line carries the model count');

    const switches = findAll(card, 'settings-switch');
    assert.equal(switches.length, 1, 'one master toggle');

    const chevrons = findAll(card, 'settings-chevron');
    assert.equal(chevrons.length, 1, 'one expand chevron');

    // Collapsed by default — no metadata block or model rows.
    assert.equal(findAll(card, 'settings-meta').length, 0, 'meta block absent when collapsed');
    assert.equal(findAll(card, 'settings-models').length, 0, 'model rows absent when collapsed');
  });

  it('settingsCliCard renders a zero-model CLI as one line with no chevron', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = { id: 'codex', name: 'codex', status: 'ok', statusText: 'Ready', quota: null, models: [] };
    const card = settingsCliCard(cli);

    const chevrons = findAll(card, 'settings-chevron');
    assert.equal(chevrons.length, 0, 'nothing to expand → no chevron at all');

    const line2 = findAll(card, 'settings-cli-line2');
    assert.equal(line2.length, 1, 'the meta line still renders');
    assert.match(textOf(line2[0]), /Uses its own default/, 'plain zero-model copy');

    const switches = findAll(card, 'settings-switch');
    assert.equal(switches.length, 1, 'the master toggle stays');
  });

  it('settingsCliCard renders a retired model row dimmed, badge-only, no switch', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = {
      id: 'zclaude', name: 'zclaude', status: 'ok', statusText: 'Ready', quota: null,
      models: [
        { id: 'glm-5.3-flash', name: 'glm-5.3-flash', key: 'zclaude/glm-5.3-flash', enabled: true, def: true },
        { id: 'glm-4.7', name: 'glm-4.7', key: 'zclaude/glm-4.7', enabled: true, retired: true },
      ],
    };
    env.state.settingsOpen.add('zclaude');
    // Brief 03: retired rows live in a collapsed "Retired" section — open it
    // explicitly, exactly as an operator tap would.
    env.state.settingsSectionOpen.set('zclaude:retired', true);
    const card = settingsCliCard(cli);

    const retired = findAll(card, 'settings-model-retired');
    assert.equal(retired.length, 1, 'exactly one retired row');
    assert.match(textOf(retired[0]), /Retired — kept for older records/, 'the quiet badge copy');
    assert.equal(findAll(retired[0], 'settings-switch').length, 0, 'never toggleable');
    assert.equal(
      findAll(card, 'settings-switch').length, 2,
      'master toggle + the one live model switch only');

    // The retired row never counts toward "off" even while enabled=false.
    const offCli = JSON.parse(JSON.stringify(cli));
    (offCli.models[1] as Record<string, unknown>).enabled = false;
    const card2 = settingsCliCard(offCli);
    const line2 = findAll(card2, 'settings-cli-line2');
    assert.doesNotMatch(textOf(line2[0]), /off/, 'a retired row is never an "off" count');
  });

  it('copy guard: the settings slice never says CLI, config.yaml, or declared', () => {
    const src = appSrc();
    const slice = sliceFrom(src, '// Settings & Models view (WP3, 2026-10-24)',
      '// Desktop master-detail split (UI redesign phase 2)', 'settings block');
    // Operator-visible copy = string literals. A naive regex over raw source
    // mis-captures across comments that contain apostrophes/quotes, so scan
    // with a tiny state machine: skip // and /* */ comments, collect the
    // contents of ', " and ` literals (escape-aware, template ${} left raw —
    // its inner literals are collected by the same scan).
    const literals: string[] = [];
    let cur = '';
    let mode: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code';
    for (let i = 0; i < slice.length; i++) {
      const ch = slice[i];
      const next = slice[i + 1];
      if (mode === 'code') {
        if (ch === '/' && next === '/') { mode = 'line'; i++; continue; }
        if (ch === '/' && next === '*') { mode = 'block'; i++; continue; }
        if (ch === "'") { mode = 'single'; cur = ''; continue; }
        if (ch === '"') { mode = 'double'; cur = ''; continue; }
        if (ch === '`') { mode = 'template'; cur = ''; continue; }
        continue;
      }
      if (mode === 'line') { if (ch === '\n') mode = 'code'; continue; }
      if (mode === 'block') { if (ch === '*' && next === '/') { mode = 'code'; i++; } continue; }
      if (ch === '\\') { cur += slice[i + 1] ?? ''; i++; continue; }
      if ((mode === 'single' && ch === "'") || (mode === 'double' && ch === '"') ||
          (mode === 'template' && ch === '`')) {
        literals.push(cur); cur = ''; mode = 'code'; continue;
      }
      cur += ch;
    }
    const banned = /\bCLI\b|config\.yaml|declared|CLI default is used/;
    const bad = literals.filter((s) => banned.test(s));
    assert.deepEqual(bad, [], 'operator-visible copy speaks of assistants, never CLIs');
  });

  it('settingsCliCard renders model rows and metadata when expanded', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = JSON.parse(JSON.stringify(CLI_DATA[0]));
    env.state.settingsOpen.add('agy');
    const card = settingsCliCard(cli);
    assert.equal(card.attrs['data-open'], '1');

    const metas = findAll(card, 'settings-meta');
    assert.equal(metas.length, 1, 'metadata block present when expanded');
    assert.ok(findAll(card, 'settings-q-row').length >= 1, 'quota rows present');

    const modelList = findAll(card, 'settings-models');
    assert.equal(modelList.length, 1, 'model list present');
    const modelRows = findAll(card, 'settings-model');
    assert.equal(modelRows.length, 2,
      'M1: gemini-3.8-flash-{high,medium} share ONE grouped row, gemini-3.7-flash-low stays its own row');
  });

  it('groups a merged worker quota by model family and notes a spent family', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    // Server shape for the merged agy: one file, two pools, four windows.
    const cli = {
      id: 'agy', name: 'agy', sub: undefined, status: 'ok', statusText: 'Ready',
      statusDetail: 'Claude and GPT models spent — resets 20:36',
      cooling: null, limited: null,
      quota: { at: '2 min ago', stale: false, windows: [
        { label: 'Gemini Models/5h', pct: 3.2, resets: null, pool: 'gemini' },
        { label: 'Claude and GPT models/5h', pct: 100, resets: null, pool: '3p' },
        { label: 'Gemini Models/weekly', pct: 54.8, resets: null, pool: 'gemini' },
        { label: 'Claude and GPT models/weekly', pct: 54.4, resets: null, pool: '3p' },
      ] },
      cost: null, price_summary: null, models: [],
    };
    env.state.settingsOpen.add('agy');
    const card = settingsCliCard(cli as Record<string, unknown>);

    const groups = findAll(card, 'settings-q-group');
    assert.deepEqual(groups.map((g) => textOf(g)), ['Gemini Models', 'Claude and GPT models'],
      'each family is named once, not on every row');
    assert.equal(findAll(card, 'settings-q-row').length, 4, 'all four windows still render');
    assert.deepEqual(findAll(card, 'settings-q-k').map((k) => textOf(k)), ['5h', 'weekly', '5h', 'weekly'],
      'the family name is not repeated in the row label');
    assert.match(textOf(card), /Claude and GPT models spent — resets 20:36/,
      'the ready-with-a-spent-family note explains the full bars');
  });

  it('a single-pool worker keeps the flat two-bar layout (no group captions)', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = JSON.parse(JSON.stringify(CLI_DATA[0]));
    env.state.settingsOpen.add('agy');
    const card = settingsCliCard(cli);
    assert.equal(findAll(card, 'settings-q-group').length, 0, 'no captions without pools');
    assert.deepEqual(findAll(card, 'settings-q-k').map((k) => textOf(k)), ['Weekly', '5-hour'],
      'labels unchanged for the single-pool shape');
  });

  it('settingsCliCard toggle PATCHes and rolls back on failure', async () => {
    const env = makeEnv();
    env.apiError = new Error('Network down');
    const { settingsToggleCli, settingsPatch } = settingsFns(env);
    env.state.settingsModels = JSON.parse(JSON.stringify(CLI_DATA)) as Record<string, unknown>[];
    const cli = env.state.settingsModels![0];
    const wasOn = cli.enabled;

    await settingsToggleCli(cli);
    assert.equal(cli.enabled, !wasOn, 'optimistically flipped');
    assert.equal(env.apiCalls.length, 1, 'one PATCH fired');
    assert.match(env.apiCalls[0].path, /\/settings\/models/);
    assert.equal(env.apiCalls[0].method, 'PATCH');
    assert.deepEqual(JSON.parse(String(env.apiCalls[0].body)), { cli: { agy: false } },
      'the CLI toggle PATCHes the object-map body, never the old array shape');
  });

  it('settingsPatch runs rollback when the API rejects', async () => {
    const env = makeEnv();
    env.apiError = new Error('Server error');
    const { settingsPatch } = settingsFns(env);
    let rolledBack = false;

    await settingsPatch({ cli: { x: false } }, () => { rolledBack = true; });
    assert.ok(rolledBack, 'rollback ran on failure');
    assert.ok(env.notices.some((n) => n.includes('Could not update settings')));
  });

  it('settingsPatch succeeds silently when the API accepts', async () => {
    const env = makeEnv();
    const { settingsPatch } = settingsFns(env);
    env.patchSnapshotBody = serverSettingsSnapshot();

    await settingsPatch({ model: { 'agy/gemini-3.8-flash-medium': false } }, null);
    assert.equal(env.apiCalls.length, 1);
    assert.equal(env.apiCalls[0].method, 'PATCH');
    assert.equal(env.apiCalls[0].path, '/settings/models');
    assert.deepEqual(JSON.parse(String(env.apiCalls[0].body)), { model: { 'agy/gemini-3.8-flash-medium': false } },
      'the model toggle PATCHes the object-map body, never the old array shape');
    assert.equal(env.notices.length, 0, 'no notice on success');
    // The response snapshot is adopted through the adapter — state holds the
    // display shape, not the raw server rows.
    const clis = env.state.settingsModels!;
    assert.ok(Array.isArray(clis) && clis.length === 2, 'PATCH response snapshot adopted');
    assert.equal((clis[0].models as Record<string, unknown>[])[1].key, 'agy/gemini-3.8-flash-medium');
  });

  it('settingsToggleModel PATCHes only the model, not the CLI', async () => {
    const env = makeEnv();
    const { settingsToggleModel } = settingsFns(env);
    env.state.settingsModels = JSON.parse(JSON.stringify(CLI_DATA)) as Record<string, unknown>[];
    const cli = env.state.settingsModels![0];
    const model = (cli.models as Record<string, unknown>[])[0];

    await settingsToggleModel(cli, model);
    assert.equal(model.enabled, false, 'model flipped optimistically');
    assert.equal(env.apiCalls.length, 1);
    assert.equal(env.apiCalls[0].method, 'PATCH');
    assert.deepEqual(JSON.parse(String(env.apiCalls[0].body)), { model: { 'agy/gemini-3.8-flash-high': false } },
      'PATCH body is { model: { "<cli>/<model>": bool } } keyed by m.key');
    assert.notEqual(cli.enabled, false, 'the CLI itself is not toggled');
  });

  it('settingsResetAll turns everything on', () => {
    const env = makeEnv();
    const { settingsResetAll } = settingsFns(env);
    env.state.settingsModels = JSON.parse(JSON.stringify(CLI_DATA)) as Record<string, unknown>[];
    env.state.settingsModels![0].enabled = false;
    env.state.settingsOnlyOff = true;
    env.state.settingsQuery = 'gemini';

    settingsResetAll();
    assert.ok(env.state.settingsModels!.every((c: any) => c.enabled), 'all CLIs on');
    assert.ok(env.state.settingsModels!.every((c: any) =>
      (c.models as any[]).every((m: any) => m.enabled)), 'all models on');
    assert.equal(env.state.settingsOnlyOff, false, 'filter cleared');
    assert.equal(env.state.settingsQuery, '', 'search cleared');
    assert.equal(env.state.settingsOpen.size, 0, 'all cards collapsed');
    assert.equal(env.apiCalls.length, 1, 'one PATCH sent');
  });

  it('settingsDominantPrice returns the most common price tier', () => {
    const { settingsDominantPrice } = settingsFns(makeEnv());
    const dom = settingsDominantPrice(CLI_DATA[0]);
    assert.ok(dom, 'a dominant price is found');
    assert.equal(dom!.key, '0.75/3.75', 'the shared $0.75 in / $3.75 out tier');
    assert.equal(dom!.count, 3, 'three models share it');
  });

  it('settingsDominantPrice returns null for a CLI with all unpriced models', () => {
    const { settingsDominantPrice } = settingsFns(makeEnv());
    const dom = settingsDominantPrice(CLI_DATA[1]); // codex — no prices
    assert.equal(dom, null);
  });

  it('settingsPriceLabel formats price and free tiers', () => {
    const { settingsPriceLabel } = settingsFns(makeEnv());
    assert.equal(settingsPriceLabel('0.75/3.75'), '$0.75 in / $3.75 out per million tokens');
    assert.equal(settingsPriceLabel('free'), 'free');
  });

  it('settingsModelFact returns the right inline fact per model', () => {
    const { settingsModelFact, settingsDominantPrice } = settingsFns(makeEnv());
    const dom = settingsDominantPrice(CLI_DATA[0]);
    // When no dominant price (dom=null), no fact is shown even for free models.
    assert.equal(settingsModelFact({ name: 'x', free: true }, null), '');
    assert.equal(settingsModelFact({ name: 'x', limited: '05:30 tomorrow' }, null),
      'limited until 05:30 tomorrow');
    // Matches the dominant price → empty (no fact needed).
    assert.equal(
      settingsModelFact({ name: 'x', price: [0.75, 3.75] }, dom), '');
  });

  it('loadSettings adapts a real server snapshot into the display shape', async () => {
    const env = makeEnv();
    const { loadSettings } = settingsFns(env);
    const snap = serverSettingsSnapshot();
    // Model-level limited_until is a FUTURE timestamp: the adapter must render it
    // through resetClockLabel (local clock text) — relativeTime here produced the
    // nonsense "limited until just now" for any future limit (v226 fix).
    const modelLimitedUntil = new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString();
    (snap.workers[0].models[0] as Record<string, unknown>).limited_until = modelLimitedUntil;
    env.settingsSnapshotBody = snap;

    await loadSettings();
    assert.equal(env.apiCalls.length, 1, 'one GET fired');
    assert.equal(env.apiCalls[0].path, '/settings/models');
    assert.equal(env.apiCalls[0].method, 'GET');

    const clis = env.state.settingsModels!;
    assert.ok(Array.isArray(clis), 'state.settingsModels is the adapted display array');
    assert.equal(clis.length, 2, 'both workers adapted');

    // Worker 1: every display field traces to a server field.
    const agy = clis[0];
    assert.equal(agy.id, 'agy');
    assert.equal(agy.name, 'agy');
    assert.equal(agy.enabled, true);
    assert.equal(agy.sub, undefined, 'the models_note narration never renders — the expanded list IS the declaration');
    assert.equal(agy.modelCount, 2, 'the live model count is adapted for the meta line');
    assert.equal(agy.status, 'cooling', 'status.kind out-of-quota → cooling chip class');
    assert.equal(agy.statusText, 'Out of quota', 'status.label → statusText verbatim');
    assert.match(String(agy.cooling), /m$|h$/, 'cooldown.until → relative cooling text');
    // The expected label mirrors resetClockLabel's own day rule: a +2h fixture
    // run between 22:00 and 24:00 local lands TOMORROW, and the adapter
    // correctly prefixes "tomorrow " (time bomb fixed 2026-11-14 — the bare
    // time expectation went red every late-evening run). The +26h model limit
    // below rides the same helper: "tomorrow" only holds before 22:00 local.
    const expectedResetLabel = (iso: string): string => {
      const at = new Date(iso);
      const startOfDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      const dayDiff = Math.round((startOfDay(at) - startOfDay(new Date())) / 86400000);
      const hhmm = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const prefix =
        dayDiff <= 0 ? '' :
        dayDiff === 1 ? 'tomorrow ' :
        dayDiff < 7 ? at.toLocaleDateString('en', { weekday: 'short' }) + ' ' :
        (() => {
          const parts = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short' }).formatToParts(at);
          const dd = (parts.find((p) => p.type === 'day') || {}).value;
          const mon = (parts.find((p) => p.type === 'month') || {}).value;
          return (dd && mon ? dd + ' ' + mon : '') + ' ';
        })();
      return prefix + hhmm;
    };
    const expectedUntil = expectedResetLabel(snap.workers[0].cooldown!.until);
    assert.deepEqual(agy.limited, { until: expectedUntil, reason: '[quota-exhausted] 5h window is spent' },
      'cooldown.until renders through resetClockLabel — the viewer\'s local clock, never the raw UTC ISO the server sends');
    assert.equal(
      (agy.models as Array<Record<string, unknown>>)[0].limited,
      expectedResetLabel(modelLimitedUntil),
      'model limited_until renders local clock text, never the "just now" relativeTime produced for a future limit');

    const quota = agy.quota as Record<string, unknown>;
    assert.ok(quota && typeof quota === 'object', 'quota.available → quota block');
    assert.equal(quota.stale, true);
    const windows = quota.windows as Array<Record<string, unknown>>;
    assert.equal(windows.length, 2);
    assert.equal(windows[0].label, '5h');
    assert.equal(windows[0].pct, 100, 'used_pct → pct');
    assert.equal(windows[1].pct, 40.1);
    assert.equal(windows[1].label, '7d');
    assert.ok(typeof quota.at === 'string' && (quota.at as string).length > 0, 'measured_at → relative "at"');

    const cost = agy.cost as Record<string, unknown>;
    assert.equal(cost.usd, 30.69);
    assert.equal(cost.tokens, '227.9M');
    assert.equal(cost.runs, 62);

    const price = agy.price_summary as Record<string, unknown>;
    assert.ok(price, 'price → price_summary');
    assert.equal(price.input, 0.75);
    assert.equal(price.output, 3.75);
    assert.equal(price.models, 2);
    assert.equal(price.models_total, 2);

    const models = agy.models as Array<Record<string, unknown>>;
    assert.equal(models.length, 2);
    assert.equal(models[0].name, 'gemini-3.8-flash-high', 'label → name');
    assert.equal(models[0].def, true, 'is_default → def');
    assert.equal(models[0].key, 'agy/gemini-3.8-flash-high', 'key carried through for PATCH');
    assert.equal(models[0].enabled, true);
    assert.equal(models[1].key, 'agy/gemini-3.8-flash-medium');
    assert.equal(models[1].def, false);

    // Worker 2: models_total === 0 → full card (brief 03 dropped the readonly
    // stub: id/enabled/status flow through, models: [] renders the quiet row).
    const codex = clis[1];
    assert.equal(codex.readonly, undefined, 'zero-model CLI is a normal card — no readonly flag');
    assert.equal(codex.id, 'codex', 'zero-model CLI keeps its id (toggleable master switch)');
    assert.equal(codex.enabled, true, 'zero-model CLI keeps its enabled flag');
    assert.equal(codex.status, 'manual', 'manual-only kind maps through the normal kind map');
    assert.equal(codex.usesOwnDefault, true, 'zero-model → "Uses its own default" on the meta line');
    assert.equal((codex.models as unknown[]).length, 0);

    // The render path consumed the adapted state without throwing and the
    // pane got re-rendered content (not stuck on "Loading…").
    const pane = global.document.querySelector('.settings-pane');
    assert.ok(pane, 'settings pane exists');
    assert.match(textOf(pane), /All 2 on · 2 models/, 'the one-sentence summary renders');
  });
});

// ---------------------------------------------------------------------------
// M1 (vi-226af1f6629b, 2026-11-12): effort variants of one base model collapse
// into ONE row — the base name, a master toggle over every member, and one
// chip per distinct effort word. Single-member groups keep today's row shape.
// ---------------------------------------------------------------------------

/** Fire a rendered element's inline handler (the group-toggle harness idiom). */
function clickInline(el: FakeEl): void {
  const fn = el.attrs['onclick'];
  assert.equal(typeof fn, 'function', 'element carries an inline click handler');
  (fn as (ev: unknown) => void)({ stopPropagation() { /* tap stays in the row */ } });
}

describe('M1 effort grouping', () => {
  /** kilo carries model-a-{low,high} (one base, two efforts) + solo-model. */
  function groupedCli(): Record<string, unknown> {
    return {
      id: 'kilo', name: 'kilo', status: 'ok', statusText: 'Ready', quota: null, enabled: true,
      models: [
        { id: 'model-a-low', name: 'model-a-low', key: 'kilo/model-a-low', enabled: true },
        { id: 'model-a-high', name: 'model-a-high', key: 'kilo/model-a-high', enabled: true, def: true },
        { id: 'solo-model', name: 'solo-model', key: 'kilo/solo-model', enabled: true },
      ],
    };
  }

  it('two effort variants of one base render ONE row with both effort chips', () => {
    const env = makeEnv();
    const { settingsCliCard, settingsModelGroups } = settingsFns(env);
    const cli = groupedCli();
    env.state.settingsOpen.add('kilo');
    const card = settingsCliCard(cli);

    const rows = findAll(card, 'settings-model');
    assert.equal(rows.length, 2, 'model-a-{low,high} collapse into one row; solo-model stays its own');

    const groups = settingsModelGroups(cli, cli.models as Record<string, unknown>[]);
    assert.equal(groups.length, 2, 'two groups, not three raw rows');
    const g = groups.find((gr) => gr.base === 'model-a');
    assert.ok(g, 'the base id with the effort suffix removed is the group key');
    assert.deepEqual(g!.members.map((m) => m.id), ['model-a-low', 'model-a-high']);

    const chips = findAll(card, 'settings-effort-chip');
    assert.equal(chips.length, 2, 'one chip per DISTINCT effort word in the group');
    assert.deepEqual(chips.map((ch) => textOf(ch)), ['Low', 'High'], 'label = capitalized effort word');

    const grouped = rows.find((r) => textOf(r).includes('Low') && textOf(r).includes('High'));
    assert.ok(grouped, 'the grouped row carries both chips');
    assert.match(textOf(grouped!), /Default/, 'Default badge when ANY member is default');
  });

  it('the grouped row master toggle PATCHes both members in ONE request', async () => {
    const env = makeEnv();
    const { settingsModelGroups, settingsToggleModelGroup } = settingsFns(env);
    const cli = groupedCli();

    const g = settingsModelGroups(cli, cli.models as Record<string, unknown>[]).find((gr) => gr.base === 'model-a')!;
    await settingsToggleModelGroup(cli, g.members);

    assert.equal(env.apiCalls.length, 1, 'one PATCH for the whole group');
    assert.equal(env.apiCalls[0].method, 'PATCH');
    const body = JSON.parse(String(env.apiCalls[0].body));
    assert.deepEqual(body.model, {
      'kilo/model-a-low': false,
      'kilo/model-a-high': false,
    }, 'all-on group turns both member keys off in one request');
    assert.equal('cli' in body, false, 'the assistant was already on — no cli field');
  });

  it('a single-effort model keeps today\'s row shape', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = groupedCli();
    env.state.settingsOpen.add('kilo');
    const card = settingsCliCard(cli);

    const solo = findAll(card, 'settings-model').find((r) => textOf(r).includes('Solo Model'))!;
    assert.ok(solo, 'the single-member group renders');
    assert.equal(findAll(solo, 'settings-effort-chip').length, 0, 'no chips on a memberless-effort row');
    assert.equal(findAll(solo, 'settings-switch').length, 1, 'its own row switch, exactly as today');
    assert.equal(findAll(solo, 'settings-m-effort').length, 0, 'no effort badge — solo-model has no effort suffix');
  });

  it('turning the high chip off PATCHes only the high member\'s keys', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = groupedCli();
    env.state.settingsOpen.add('kilo');
    const card = settingsCliCard(cli);

    const high = findAll(card, 'settings-effort-chip').find((ch) => textOf(ch) === 'High')!;
    clickInline(high);

    assert.equal(env.apiCalls.length, 1, 'one PATCH from the chip tap');
    const body = JSON.parse(String(env.apiCalls[0].body));
    assert.deepEqual(body.model, { 'kilo/model-a-high': false },
      'the chip toggles only the members carrying that effort word');
  });

  it('one member on, one off: the chip reads indeterminate and the master reads mixed', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = groupedCli();
    (cli.models as Record<string, unknown>[])[0].enabled = false; // model-a-low off, high on
    env.state.settingsOpen.add('kilo');
    const card = settingsCliCard(cli);

    const low = findAll(card, 'settings-effort-chip').find((ch) => textOf(ch) === 'Low')!;
    assert.equal(low.attrs['aria-checked'], 'false', 'its one member is off');
    const high = findAll(card, 'settings-effort-chip').find((ch) => textOf(ch) === 'High')!;
    assert.equal(high.attrs['aria-checked'], 'true', 'its one member is on');

    // A fast/priority variant is its OWN group since the (base, variant)
    // partition (2026-11-17): it never shares the normal variant's chip, so the
    // chip keeps its one member's state and the variant is a separate row.
    (cli.models as Record<string, unknown>[]).push(
      { id: 'model-a-high-fast', name: 'model-a-high-fast', key: 'kilo/model-a-high-fast', enabled: false });
    const card2 = settingsCliCard(cli);
    const high2 = findAll(card2, 'settings-effort-chip').find((ch) => textOf(ch) === 'High')!;
    assert.equal(high2.attrs['aria-checked'], 'true', 'the fast variant does not leak into the normal row chip');

    // The row master still reads the knob's mixed state: model-a-low off, model-a-high on.
    const master = findAll(card2, 'settings-model').find((r) => findAll(r, 'settings-effort-chip').length > 0)!;
    const rowSwitch = findAll(master, 'settings-switch')[0];
    assert.equal(rowSwitch.attrs['aria-checked'], 'mixed', 'the row master carries the knob\'s mixed state');
    assert.equal(rowSwitch.attrs['aria-pressed'], 'false', 'mixed never reads as a plain ON switch');
  });

  it('limited fact: ANY member limited shows the warn fact; price fact is the first non-empty', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = groupedCli();
    (cli.models as Record<string, unknown>[])[0].limited = '05:30 tomorrow';
    env.state.settingsOpen.add('kilo');
    const card = settingsCliCard(cli);

    const grouped = findAll(card, 'settings-model').find((r) => textOf(r).includes('Low'))!;
    const fact = findAll(grouped, 'settings-m-fact');
    assert.equal(fact.length, 1);
    assert.match(textOf(fact[0]), /limited until 05:30 tomorrow/, 'the warn fact wins over price');
    assert.ok(String(fact[0].attrs['class']).includes('settings-warn'), 'warn styling');
  });

  it('pagination counts GROUPS, not raw model rows', () => {
    // 60 base models across 100 ids: 40 bases with low+high variants, 20 plain.
    const models: Record<string, unknown>[] = [];
    for (let i = 0; i < 40; i++) {
      models.push({ id: `base-${i}-low`, name: `base-${i}-low`, key: `big/base-${i}-low`, enabled: true });
      models.push({ id: `base-${i}-high`, name: `base-${i}-high`, key: `big/base-${i}-high`, enabled: true });
    }
    for (let i = 40; i < 60; i++) {
      models.push({ id: `base-${i}`, name: `base-${i}`, key: `big/base-${i}`, enabled: true });
    }
    const cli = { id: 'big', name: 'big', status: 'ok', statusText: 'Ready', quota: null, enabled: true, models };
    const env = makeEnv();
    const { settingsCliCard, settingsModelGroups } = settingsFns(env);
    env.state.settingsOpen.add('big');

    assert.equal(settingsModelGroups(cli, cli.models as Record<string, unknown>[]).length, 60,
      '60 groups, not 100 raw ids');
    const card = settingsCliCard(cli);
    const rows = findAll(card, 'settings-model');
    assert.equal(rows.length, 25, 'page 0 renders 25 GROUPS');
    const pager = findAll(card, 'settings-pager');
    assert.equal(pager.length, 1);
    assert.match(textOf(pager[0]), /1–25 of 60/, 'the range counts groups');

    env.state.settingsSectionPage.set('big:live', 1);
    const card2 = settingsCliCard(cli);
    assert.match(textOf(findAll(card2, 'settings-pager')[0]), /26–50 of 60/, 'page 1 slices groups');
  });

  it('a search query matching the base name or a member id keeps the whole group', () => {
    const env = makeEnv();
    const { settingsCliCard } = settingsFns(env);
    const cli = groupedCli();
    env.state.settingsOpen.add('kilo');

    env.state.settingsQuery = 'model-a-low';
    const cardA = settingsCliCard(cli);
    const rowsA = findAll(cardA, 'settings-model');
    assert.equal(rowsA.length, 1, 'a member id match keeps its whole GROUP, hides the solo row');
    assert.ok(textOf(rowsA[0]).includes('High'), 'the kept grouped row still carries the other effort chip');

    env.state.settingsQuery = 'model-a';
    const cardB = settingsCliCard(cli);
    const rowsB = findAll(cardB, 'settings-model');
    assert.equal(rowsB.length, 1, 'the base-id match keeps the grouped row');
    assert.ok(textOf(rowsB[0]).includes('Low') && textOf(rowsB[0]).includes('High'),
      'the whole group renders');

    env.state.settingsQuery = 'solo';
    const cardC = settingsCliCard(cli);
    const rowsC = findAll(cardC, 'settings-model');
    assert.equal(rowsC.length, 1, 'an unrelated query keeps only its own row');
    assert.ok(textOf(rowsC[0]).includes('Solo Model'), 'the solo row survives');
  });
});

// ---------------------------------------------------------------------------
// M2 (vi-226af1f6629b, 2026-11-12): the facet filter sheet — Assistant /
// Family / Provider multi-selects with counts; OR within a facet, AND across;
// empty selection = the view exactly as today.
// ---------------------------------------------------------------------------

describe('M2 facet filter', () => {
  /** kilo (aggregator: openai/… and zai-org/… ids resolve providers) + devin. */
  function facetClis(): Record<string, unknown>[] {
    return [
      { id: 'kilo', name: 'kilo', status: 'ok', statusText: 'Ready', quota: null, enabled: true, models: [
        { id: 'openai/gpt-5.6-mini', name: 'gpt-5.6-mini', key: 'kilo/openai/gpt-5.6-mini', enabled: true },
        { id: 'zai-org/mof-8b', name: 'mof-8b', key: 'kilo/zai-org/mof-8b', enabled: true },
      ] },
      { id: 'devin', name: 'devin', status: 'ok', statusText: 'Ready', quota: null, enabled: true, models: [
        { id: 'swe-2-max', name: 'swe-2-max', key: 'devin/swe-2-max', enabled: true },
      ] },
    ];
  }

  it('provider map: modelDisplay maker first, then the org-prefix canonical map', () => {
    const { settingsProviderFacet } = settingsFns(makeEnv());
    assert.equal(settingsProviderFacet('kilo', 'openai/gpt-5.6-mini'), 'OpenAI');
    assert.equal(settingsProviderFacet('kilo', 'zai-org/mof-8b'), 'Z.ai', 'zai-org maps to Z.ai');
    assert.equal(settingsProviderFacet('devin', 'swe-2'), null,
      'no maker and no org prefix → the id carries no provider facet');
  });

  it('facet values: assistant counts live rows, family falls back to the base id', () => {
    const env = makeEnv();
    const { settingsFacetValues } = settingsFns(env);
    env.state.settingsModels = facetClis();
    const vals = settingsFacetValues(env.state.settingsModels);

    assert.deepEqual(vals.assistant.map((v) => [v.value, v.count]), [['kilo', 2], ['devin', 1]],
      'assistant = the CLI name, count = live model rows, sorted count desc');
    assert.deepEqual(vals.provider.map((v) => v.value), ['OpenAI', 'Z.ai'],
      'provider chips exist only where a provider resolves; name asc on ties');
    const familyVals = vals.family.map((v) => v.value).sort();
    assert.deepEqual(familyVals, ['openai/gpt-5.6-mini', 'swe-2', 'zai-org/mof-8b'],
      'family falls back to the M1 base id when m.family is absent');
  });

  it('family uses m.family when present', () => {
    const { settingsFacetValues } = settingsFns(makeEnv());
    const clis = [{ id: 'kilo', name: 'kilo', models: [
      { id: 'nvidia/nemotron-3-soft', key: 'kilo/nvidia/nemotron-3-soft', enabled: true, family: 'nemotron' },
      { id: 'nvidia/nemotron-3-hard', key: 'kilo/nvidia/nemotron-3-hard', enabled: true },
    ] }];
    const vals = settingsFacetValues(clis);
    assert.deepEqual(vals.family.map((v) => v.value).sort(),
      ['nemotron', 'nvidia/nemotron-3-hard'],
      'present m.family wins; absent falls back to the FULL base id (no effort suffix to strip here)');
    assert.deepEqual(vals.provider.map((v) => v.value), ['NVIDIA'],
      'the same base resolves its provider once per value');
  });

  it('OR within a facet, AND across facets, empty = unfiltered', () => {
    const env = makeEnv();
    const { settingsFacetFilterClis } = settingsFns(env);
    env.state.settingsModels = facetClis();

    assert.equal(settingsFacetFilterClis(env.state.settingsModels!).length, 2,
      'no selection → the list exactly as today');

    env.state.settingsFacets.provider = new Set(['OpenAI', 'Z.ai']); // OR within
    let out = settingsFacetFilterClis(env.state.settingsModels!);
    assert.deepEqual(out.map((c) => c.id), ['kilo'], 'either provider keeps kilo; devin has none');

    env.state.settingsFacets.family = new Set(['swe-2']); // AND across
    out = settingsFacetFilterClis(env.state.settingsModels!);
    assert.equal(out.length, 0, 'no model is both an OpenAI/Z.ai provider and the swe-2 family');

    env.state.settingsFacets.family = new Set(['openai/gpt-5.6-mini', 'zai-org/mof-8b']);
    out = settingsFacetFilterClis(env.state.settingsModels!);
    assert.deepEqual(out.map((c) => c.id), ['kilo'], 'OR within family keeps the card');

    env.state.settingsFacets.provider.clear();
    env.state.settingsFacets.family.clear();
    out = settingsFacetFilterClis(env.state.settingsModels!);
    assert.equal(out.length, 2, 'Clear all restores the unfiltered list');
  });

  it('a card hides entirely when none of its models matches; the summary stays global', () => {
    const env = makeEnv();
    const { settingsModelsPane } = settingsFns(env);
    env.state.settingsModels = facetClis();
    env.state.settingsFacets.provider = new Set(['OpenAI']);

    const pane = settingsModelsPane();
    const cards = findAll(pane, 'settings-cli');
    assert.deepEqual(cards.map((c) => textOf(findAll(c, 'settings-cli-name')[0])), ['kilo'],
      'devin (no resolvable provider) hides entirely');
    assert.match(textOf(findAll(pane, 'settings-summary')[0]), /All 2 on · 3 models/,
      'the summary line keeps showing GLOBAL counts');
  });

  it('the Filters button badge counts active selections; Apply commits, X dismisses', async () => {
    const env = makeEnv();
    const api = settingsFns(env);
    env.state.settingsModels = facetClis();

    let btn = findAll(api.settingsModelsPane(), 'settings-filters-btn');
    assert.equal(btn.length, 1, 'a Filters button sits beside the search box');
    assert.equal(textOf(btn[0]), 'Filters', 'no badge when nothing is selected');
    assert.equal(api.settingsFacetsActiveCount(), 0);

    env.state.settingsFacets.provider.add('OpenAI');
    btn = findAll(api.settingsModelsPane(), 'settings-filters-btn');
    assert.match(textOf(btn[0]), /1/, 'the badge shows the active-filter count');
    assert.equal(api.settingsFacetsActiveCount(), 1);

    // Open the sheet, pick Z.ai in the draft, dismiss via X — nothing commits.
    api.openSettingsFacetSheet();
    const sheet = api.__sheetEl();
    assert.ok(sheet, 'the sheet mounts into the document');
    const zaiChip = findAll(api.__sheetBody()!, 'settings-facet-chip').find((e) => textOf(e).includes('Z.ai'))!;
    assert.ok(zaiChip, 'the Provider section carries a Z.ai chip with its count');
    assert.match(textOf(zaiChip), /1/, 'the chip carries its live count');
    clickInline(zaiChip);
    assert.equal(api.settingsFacetsActiveCount(), 1, 'a draft pick does not commit');

    const close = walk(sheet).find((e) => isEl(e) && e.attrs['aria-label'] === 'Close')!;
    clickInline(close);
    assert.ok(env.sheetCloses >= 1, 'X closes the sheet');
    assert.equal(api.settingsFacetsActiveCount(), 1, 'dismiss keeps the committed selection untouched');
    assert.deepEqual([...env.state.settingsFacets.provider], ['OpenAI']);
    assert.equal(env.state.settingsFacetDraft, null, 'the discarded draft is cleared');

    // Re-open, pick Z.ai, Apply — the draft commits.
    api.openSettingsFacetSheet();
    const zaiChip2 = findAll(api.__sheetBody()!, 'settings-facet-chip').find((e) => textOf(e).includes('Z.ai'))!;
    clickInline(zaiChip2);
    const apply = walk(api.__sheetBody()!).find((e) => isEl(e) && textOf(e) === 'Apply')!;
    await clickInline(apply);
    assert.equal(api.settingsFacetsActiveCount(), 2, 'Apply commits the draft selection');
    assert.deepEqual([...env.state.settingsFacets.provider].sort(), ['OpenAI', 'Z.ai']);
    assert.equal(env.state.settingsFacetDraft, null);
    assert.ok(env.sheetCloses >= 2, 'Apply closes the sheet');
  });
});

// ---------------------------------------------------------------------------
// The REAL h() helper — the quota bar's fill width rides on it (2026-10-26)
//
// The harness above stubs h(), so it cannot see what h() does with an attr
// value. The quota bar passes `style: { width: pct + '%' }` — an OBJECT. When
// h() sent that through setAttribute, the element got style="[object Object]",
// no inline width, and the CSS made every bar paint 100% full. These cases run
// the REAL h() and the REAL settingsMetaBlock, so a regression fails here.
// ---------------------------------------------------------------------------

interface RealEl {
  tag: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  className: string;
  dataset: Record<string, string>;
  children: unknown[];
  nodeType: number;
  append: (...kids: unknown[]) => void;
  appendChild: (kid: unknown) => unknown;
  setAttribute: (k: string, v: unknown) => void;
  addEventListener: () => void;
}

function realEl(tag: string): RealEl {
  return {
    tag, attrs: {}, style: {}, className: '', dataset: {}, children: [], nodeType: 1,
    append(this: RealEl, ...kids: unknown[]) { this.children.push(...kids.flat(Infinity)); },
    appendChild(this: RealEl, kid: unknown) { this.children.push(kid); return kid; },
    setAttribute(this: RealEl, k: string, v: unknown) { this.attrs[k] = String(v); },
    addEventListener() {},
  };
}

/** Real h() + real settingsMetaBlock, evaluated with a minimal document. */
function realMetaBlock(): (c: Record<string, unknown>) => RealEl {
  const src = appSrc();
  const hSrc = sliceFrom(src, 'function h(tag, attrs, ...children) {', 'const SVG_NS', 'h()');
  const metaSrc = sliceFrom(src, 'function settingsQuotaGroups(windows) {',
    'function settingsDominantPrice(c) {', 'quota grouping + settingsMetaBlock');
  const fakeDoc = {
    createElement: (tag: string) => realEl(tag),
    createTextNode: (t: string) => ({ nodeType: 3, text: t }),
  };
  global.document = fakeDoc as any;
  const factory = new Function('settingsDominantPrice', 'settingsPriceLabel',
    `${hSrc}\n${metaSrc}\n; return settingsMetaBlock;`);
  return factory(() => null, () => '') as (c: Record<string, unknown>) => RealEl;
}

function realFindAll(root: RealEl, cls: string): RealEl[] {
  const out: RealEl[] = [];
  const visit = (n: unknown): void => {
    if (!n || typeof n !== 'object' || (n as RealEl).nodeType !== 1) return;
    const el = n as RealEl;
    const classes = `${el.className} ${el.attrs['class'] ?? ''}`.split(' ');
    if (classes.includes(cls)) out.push(el);
    for (const c of el.children) visit(c);
  };
  visit(root);
  return out;
}

function quotaOnly(windows: Array<Record<string, unknown>>): Record<string, unknown> {
  return { quota: { at: 'just now', stale: false, windows }, models: [] };
}

describe('quota bar fill width (real h())', () => {
  it('fills exactly the used share of the track, not the whole line', () => {
    const block = realMetaBlock()(quotaOnly([{ label: '5h', pct: 42, resets: null }]));
    const fills = realFindAll(block, 'settings-q-fill');
    assert.equal(fills.length, 1, 'one window → one fill element');
    assert.equal(fills[0].style.width, '42%', 'inline width carries the real percentage');
    assert.equal(fills[0].attrs['style'], undefined,
      'a style OBJECT never reaches setAttribute — "[object Object]" is the old bug');
  });

  it('never lets a bar overflow the track', () => {
    const block = realMetaBlock()(quotaOnly([{ label: 'weekly', pct: 140, resets: null }]));
    const fills = realFindAll(block, 'settings-q-fill');
    assert.equal(fills[0].style.width, '100%');
  });

  it('keeps the full-bar tone at 95% and above', () => {
    const block = realMetaBlock()(quotaOnly([
      { label: '5h', pct: 100, resets: null },
      { label: 'weekly', pct: 12, resets: null },
    ]));
    const fills = realFindAll(block, 'settings-q-fill');
    assert.equal(fills.length, 2);
    assert.ok(fills[0].className.includes('settings-q-full'), 'spent window keeps the full tone');
    assert.ok(!fills[1].className.includes('settings-q-full'), '12% window is not full-toned');
    assert.equal(fills[1].style.width, '12%');
  });
});

// ---------------------------------------------------------------------------
// Shell-update attempt ceiling (WP-13, 2026-10-28)
//
// The update block of public/app.js evaluated with a fake sessionStorage —
// the same slice-from-source idiom as the settings tests above. The block
// under test spans `const LS_UPDATE_PROMPTED` .. `function startPolling()`.
// ---------------------------------------------------------------------------

interface ShellStore {
  getItem: (k: string) => string | null;
  setItem: (k: string, v: string) => void;
  data: Map<string, string>;
}

function memStore(): ShellStore {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => { data.set(k, v); },
  };
}

function throwingStore(): ShellStore {
  return {
    data: new Map<string, string>(),
    getItem: () => { throw new Error('private mode'); },
    setItem: () => { throw new Error('private mode'); },
  };
}

interface ShellEnv {
  store: ShellStore;
  prompts: number;
  reloads: number;
  logs: string[];
  timers: number;
  capture: boolean;
  composer: boolean;
  blockingNodes: unknown[];
  typedFields: Array<{ value?: unknown; disabled?: boolean; readOnly?: boolean }>;
}

interface ShellApi {
  LS_UPDATE_ATTEMPTS: string;
  SHELL_UPDATE_MAX_ATTEMPTS: number;
  SHELL_WRAPPER: boolean;
  shellUpdateDecision: (
    currentVersion: string,
    target: string | undefined,
    recorded: { version: string; attempts: number; logged?: boolean } | null,
  ) => { action: string; record: { version: string; attempts: number; logged: boolean } | null };
  readShellUpdateAttempts: () => { version: string; attempts: number; logged: boolean } | null;
  writeShellUpdateAttempts: (r: unknown) => void;
  updateAndReload: (version?: string, fromControllerChange?: boolean) => void;
  reloadForNewShell: () => void;
  shellUpdateInFlight: () => boolean;
  shellAutoReloadEligible: (wrapper: boolean) => boolean;
  doShellReload: () => void;
  setShellControllerHadControl: (v: unknown) => void;
}

/** One fresh "page": the block evaluated once carries the module-level
 *  shellUpdatePrompted/shellReloadDone flags — a new factory per call
 *  simulates a page load while the fake sessionStorage persists across them
 *  (exactly the cross-page property the ceiling exists for). */
const PLAIN_UA = 'Mozilla/5.0 test';
const WRAPPER_UA = 'Mozilla/5.0 VoiceInboxApp/1';

/** A stand-in for the page's `document.querySelector` that reads the selector the way the
 *  app's in-flight check relies on: `.widget[data-widget-kind]` must match an INPUT widget and
 *  never the out-of-date card (a `.widget` with no data attribute). A node is
 *  `{ cls: string[], data?: Record<string, unknown> }`, `data` keyed by attribute name. */
function shellFakeFind(env: ShellEnv, selector: string): unknown {
  for (const node of env.blockingNodes) {
    const n = node as { cls?: string[]; data?: Record<string, unknown> } | null;
    if (!n || typeof n !== 'object' || !Array.isArray(n.cls)) continue;
    const hit = selector.split(',').some((part) => {
      const m = /^\.([A-Za-z-]+)(?:\[([a-z-]+)\])?$/.exec(part.trim());
      if (!m) return false;
      if (!n.cls!.includes(m[1])) return false;
      return !m[2] || Object.prototype.hasOwnProperty.call(n.data ?? {}, m[2]);
    });
    if (hit) return node;
  }
  return null;
}

function shellFns(env: ShellEnv, ua: string = PLAIN_UA): ShellApi {
  const src = appSrc();
  const slice = sliceFrom(src, 'const LS_UPDATE_PROMPTED', 'function startPolling() {', 'shell-update block');
  const fakeDocument = {
    getElementById: () => null,
    querySelector: (sel: string) => shellFakeFind(env, sel),
    querySelectorAll: () => env.typedFields,
    body: { appendChild: () => { env.prompts++; } },
  };
  const fakeWindow = { location: { reload: () => { env.reloads++; } } };
  const factory = new Function(
    'state', 'h', 'document', 'window', 'sessionStorage', 'setTimeout', 'clientLogFailure', 'SHELL_VERSION', 'navigator',
    `${slice}\n; return { LS_UPDATE_ATTEMPTS, SHELL_UPDATE_MAX_ATTEMPTS, SHELL_WRAPPER, shellUpdateDecision, readShellUpdateAttempts, writeShellUpdateAttempts, updateAndReload, reloadForNewShell, shellUpdateInFlight, shellAutoReloadEligible, doShellReload, setShellControllerHadControl };`,
  );
  return factory(
    {
      get capture() { return env.capture; },
      get composer() { return env.composer ? { items: [] } : null; },
    },
    (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]) => ({
      tag,
      attrs: attrs ?? {},
      children: [...children],
      append(...kids: unknown[]) { (this.children as unknown[]).push(...kids); },
      appendChild(kid: unknown) { (this.children as unknown[]).push(kid); return kid; },
      remove() {},
    }),
    fakeDocument,
    fakeWindow,
    env.store,
    () => { env.timers++; return 0; },
    (msg: string) => { env.logs.push(String(msg)); },
    'v176',
    { userAgent: ua },
  ) as ShellApi;
}

function shellEnv(store: ShellStore = memStore()): ShellEnv {
  return { store, prompts: 0, reloads: 0, logs: [], timers: 0, capture: false, composer: false, blockingNodes: [], typedFields: [] };
}

// The prompt/ask-first bar survives only in the Android wrapper (WK-7): a plain
// browser now reloads itself when nothing is in flight. These prompt-ceiling
// cases therefore run against the wrapper user-agent explicitly.
describe('shell-update attempt ceiling (WP-13)', () => {
  it('pure decision: first attempt prompts, third suppresses, a new target re-arms', () => {
    const api = shellFns(shellEnv());
    const d0 = api.shellUpdateDecision('v176', 'v176', null);
    assert.equal(d0.action, 'noop', 'already on the target → nothing to do');

    const d1 = api.shellUpdateDecision('v176', 'v177', null);
    assert.equal(d1.action, 'prompt', 'first attempt prompts');
    assert.equal(d1.record!.version, 'v177');
    assert.equal(d1.record!.attempts, 1);
    assert.equal(d1.record!.logged, false);

    const d2 = api.shellUpdateDecision('v176', 'v177', d1.record);
    assert.equal(d2.action, 'prompt', 'second attempt still prompts');
    assert.equal(d2.record!.attempts, 2);

    const d3 = api.shellUpdateDecision('v176', 'v177', d2.record);
    assert.equal(d3.action, 'suppress', 'third attempt suppresses (attempts+1 >= 3)');
    assert.equal(d3.record!.attempts, 3);

    const d4 = api.shellUpdateDecision('v176', 'v178', d3.record);
    assert.equal(d4.action, 'prompt', 'a DIFFERENT target version re-arms');
    assert.equal(d4.record!.version, 'v178');
    assert.equal(d4.record!.attempts, 1);
    assert.equal(d4.record!.logged, false);
  });

  it('persisted across page loads: one prompt then the ceiling goes quiet, logged once', () => {
    const env = shellEnv();
    shellFns(env, WRAPPER_UA).updateAndReload('v177');           // page 1 → prompt, attempts=1
    assert.equal(env.prompts, 1);
    shellFns(env, WRAPPER_UA).updateAndReload('v177');           // page 2: the session flag suppresses
    assert.equal(env.prompts, 1, 'the prompt itself is once-per-session per version');
    const api3 = shellFns(env, WRAPPER_UA);
    api3.updateAndReload('v177');                    // page 3 → attempt 3 → suppress + log once
    assert.equal(env.logs.length, 1, 'logged once on the suppress transition');
    assert.match(env.logs[0], /shell update attempts exhausted at v177/);
    api3.updateAndReload('v177');                    // still suppressed, still one log line
    assert.equal(env.logs.length, 1, 'no second log for the same version');
    assert.equal(env.prompts, 1, 'no further prompt for the same target');
    const stored = JSON.parse(env.store.data.get('vi.shell_update_attempts')!);
    assert.equal(stored.version, 'v177');
    assert.ok(stored.attempts >= 3, 'attempts kept climbing past the ceiling');
    assert.equal(stored.logged, true);
  });

  it('a different target re-arms after suppression across loads', () => {
    const env = shellEnv();
    for (let i = 0; i < 3; i++) shellFns(env, WRAPPER_UA).updateAndReload('v177');
    assert.equal(env.prompts, 1);
    assert.equal(env.logs.length, 1);
    shellFns(env, WRAPPER_UA).updateAndReload('v178');           // new release → prompt again
    assert.equal(env.prompts, 2, 'a different target version re-arms');
  });

  it('the per-session prompt memory does not defeat the ceiling', () => {
    const env = shellEnv();
    const api = shellFns(env, WRAPPER_UA);
    api.updateAndReload('v177');                     // shows + marks vi.shell_update_prompted
    assert.equal(env.prompts, 1);
    for (let i = 0; i < 5; i++) api.updateAndReload('v177'); // same page: prompted-flag AND ceiling
    assert.equal(env.prompts, 1, 'one prompt per page as before');
    const stored = JSON.parse(env.store.data.get('vi.shell_update_attempts')!);
    assert.ok(stored.attempts >= 3, 'attempts still counted under the session flag');
  });

  it('sessionStorage failures degrade to in-memory behaviour and never throw', () => {
    const env = shellEnv(throwingStore());
    const api = shellFns(env, WRAPPER_UA);
    assert.doesNotThrow(() => {
      api.updateAndReload('v177');
      api.updateAndReload('v177');
      api.reloadForNewShell();
    });
    assert.equal(env.prompts, 1, 'prompt still shows with storage dead');
    assert.equal(env.reloads, 1, 'reload still fires with storage dead');
    assert.doesNotThrow(() => api.shellUpdateDecision('v176', 'v177', { version: 'v177', attempts: 'NaNy' as unknown as number }));
  });

  it('mid-recording defers without burning an attempt', () => {
    const env = shellEnv();
    env.capture = true;
    const api = shellFns(env, WRAPPER_UA);
    api.updateAndReload('v177');
    assert.equal(env.timers, 1, 'deferred via setTimeout');
    assert.equal(env.prompts, 0);
    assert.equal(env.store.data.has('vi.shell_update_attempts'), false, 'no attempt recorded while deferring');
  });

  it('the reload seam goes quiet once attempts are spent, still reloads fresh', () => {
    const env = shellEnv();
    env.store.setItem('vi.shell_update_attempts', JSON.stringify({ version: 'v178', attempts: 3, logged: true }));
    const api = shellFns(env, WRAPPER_UA);
    api.reloadForNewShell();
    assert.equal(env.reloads, 0, 'exhausted target → no automatic reload');
    assert.equal(env.logs.length, 0, 'already-logged record does not log again');
    const env2 = shellEnv();
    shellFns(env2, WRAPPER_UA).reloadForNewShell();
    assert.equal(env2.reloads, 1, 'no stored record → reload proceeds');
  });
});

// WK-7 (v316): what counts as "work in flight". The out-of-date card's own
// "Refresh the app" button and the "Could not load" notices are `.widget`
// blocks with no answer in them; counting them held every update back for as
// long as they were on screen. Typed text anywhere else on screen is a draft.
describe('shell update: what counts as work in flight (WK-7, v316)', () => {
  it('an input widget (one that can hold an answer) is work in flight', () => {
    const env = shellEnv();
    env.blockingNodes = [{ cls: ['widget'], data: { 'data-widget-kind': 'secret' } }];
    assert.equal(shellFns(env).shellUpdateInFlight(), true);
  });

  it('the out-of-date card and the "Could not load" notices are not', () => {
    const env = shellEnv();
    env.blockingNodes = [{ cls: ['widget'] }];
    assert.equal(shellFns(env).shellUpdateInFlight(), false, 'a .widget with no answer in it must not hold the reload');
  });

  it('an open sheet or a form set is work in flight', () => {
    for (const cls of ['sheet', 'formset']) {
      const env = shellEnv();
      env.blockingNodes = [{ cls: [cls] }];
      assert.equal(shellFns(env).shellUpdateInFlight(), true, cls);
    }
  });

  it('the out-of-date card carries no answer: it is a plain .widget block', () => {
    const card = sliceFn(appSrc(), 'invalidWidgetCard');
    assert.match(card, /class: 'widget' \}/, 'the card root is .widget with no data attribute');
    assert.doesNotMatch(card, /widgetKind/, 'nothing marks it as an input widget');
    assert.match(card, /updateAndReload\(\)/, 'its one button asks for the update');
  });

  it('typed text in a field outside the composer is a draft', () => {
    const env = shellEnv();
    env.typedFields = [{ value: '  a note typed in the dock  ' }];
    assert.equal(shellFns(env).shellUpdateInFlight(), true);
  });

  it('an empty field, a disabled field or a read-only field with a value is not', () => {
    const env = shellEnv();
    env.typedFields = [{ value: '   ' }, { value: 'x', disabled: true }, { value: 'y', readOnly: true }, { value: undefined }];
    assert.equal(shellFns(env).shellUpdateInFlight(), false);
  });

  it('when the check itself cannot run, the answer is "in flight"', () => {
    const env = shellEnv();
    env.typedFields = null as unknown as ShellEnv['typedFields'];
    assert.equal(shellFns(env).shellUpdateInFlight(), true);
  });
});

// WK-6 (v314, v315): the boot wiring itself. The cases above set the flag by hand; these run the
// service-worker block of boot(), so a seed that moves or changes cannot pass unnoticed.
describe('shell update: boot wires the first-activation refusal (WK-6)', () => {
  /** The `if ('serviceWorker' in navigator) { … }` block of boot(), run against a fake navigator
   *  so the order of its calls can be read. */
  function runBootBlock(controller: unknown) {
    const src = appSrc();
    const bootAt = src.indexOf('async function boot() {');
    assert.ok(bootAt !== -1, 'boot() not found in public/app.js');
    const start = src.indexOf("if ('serviceWorker' in navigator) {", bootAt);
    const end = src.indexOf('\n  // Cloud-gateway WP-08 (SPEC contract 8)', start);
    assert.ok(start !== -1 && end !== -1, 'boot(): the service-worker block was not found');
    const calls: string[] = [];
    let handler: (() => void) | null = null;
    const navigatorStub = {
      serviceWorker: {
        get controller() { return controller; },
        register: () => { calls.push('register'); return Promise.resolve({ update: () => Promise.resolve() }); },
        addEventListener: (type: string, fn: () => void) => { calls.push('listen:' + type); handler = fn; },
      },
    };
    const run = new Function('navigator', 'setShellControllerHadControl', 'updateAndReload', src.slice(start, end));
    run(
      navigatorStub,
      (v: unknown) => { calls.push('seed:' + (v === true)); },
      (...a: unknown[]) => { calls.push('updateAndReload:' + a.map(String).join(',')); },
    );
    return { calls, fire: () => { if (handler) handler(); } };
  }

  it('a page no worker controls yet is seeded "not controlled" BEFORE sw.js is registered', () => {
    assert.deepEqual(runBootBlock(null).calls, ['seed:false', 'register', 'listen:controllerchange']);
  });

  it('a page a worker already controls is seeded "controlled"', () => {
    assert.equal(runBootBlock({}).calls[0], 'seed:true');
  });

  it('the controllerchange handler is marked as one, so a first activation can be refused', () => {
    const b = runBootBlock(null);
    b.fire();
    assert.deepEqual(b.calls.slice(3), ['updateAndReload:undefined,true']);
  });
});

// WK-6/WK-7: a first-ever activation must not offer an update that is not
// there, and a plain browser reloads itself onto a live new shell when nothing
// is in flight — while the Android wrapper keeps the ask-first bar.
describe('shell update: automatic reload and first activation (WK-6/WK-7)', () => {
  it('plain browser, nothing in flight → one automatic reload, zero prompts', () => {
    const env = shellEnv();
    shellFns(env).updateAndReload('v177');
    assert.equal(env.reloads, 1, 'plain browser reloads itself');
    assert.equal(env.prompts, 0, 'no bar on a plain browser');
    const stored = JSON.parse(env.store.data.get('vi.shell_update_attempts')!);
    assert.equal(stored.version, 'v177');
    assert.equal(stored.attempts, 1, 'exactly one attempt counted');
  });

  it('Android wrapper, nothing in flight → zero reloads, one prompt', () => {
    const env = shellEnv();
    shellFns(env, WRAPPER_UA).updateAndReload('v177');
    assert.equal(env.reloads, 0, 'the wrapper never auto-reloads');
    assert.equal(env.prompts, 1, 'the ask-first bar is unchanged');
  });

  it('an open composer → no reload, no prompt, one deferral, no attempt', () => {
    const env = shellEnv();
    env.composer = true;
    shellFns(env).updateAndReload('v177');
    assert.equal(env.reloads, 0);
    assert.equal(env.prompts, 0);
    assert.equal(env.timers, 1, 'exactly one deferral timer');
    assert.equal(env.store.data.has('vi.shell_update_attempts'), false, 'no attempt burned while deferring');
  });

  it('an input widget on screen → same as an open composer', () => {
    const env = shellEnv();
    env.blockingNodes = [{ cls: ['widget'], data: { 'data-widget-kind': 'text' } }];
    shellFns(env).updateAndReload('v177');
    assert.equal(env.reloads, 0);
    assert.equal(env.prompts, 0);
    assert.equal(env.timers, 1);
    assert.equal(env.store.data.has('vi.shell_update_attempts'), false);
  });

  it('a first activation is not an update (WK-6)', () => {
    const env = shellEnv();
    const api = shellFns(env);
    api.setShellControllerHadControl(false);
    api.updateAndReload(undefined, true);
    assert.equal(env.reloads, 0, 'first activation must not reload');
    assert.equal(env.prompts, 0, 'first activation must not prompt');
    assert.equal(env.store.data.has('vi.shell_update_attempts'), false, 'no attempt recorded');
  });

  it('a genuine controllerchange update still lands (WK-6)', () => {
    const env = shellEnv();
    const api = shellFns(env);
    api.setShellControllerHadControl(true);
    api.updateAndReload(undefined, true);
    assert.equal(env.reloads, 1, 'a real update still reloads on a plain browser');
    assert.equal(env.prompts, 0);
  });

  it('the first activation arms the next one (a later controllerchange is a real update)', () => {
    const env = shellEnv();
    const api = shellFns(env);
    api.setShellControllerHadControl(false);
    api.updateAndReload(undefined, true);          // first activation → refused
    assert.equal(env.reloads, 0);
    api.updateAndReload(undefined, true);          // a real update in the same page → lands
    assert.equal(env.reloads, 1, 'the claim arms the next controllerchange');
  });

  it('the ceiling bounds automatic reloads and goes quiet after', () => {
    const env = shellEnv();
    shellFns(env).updateAndReload('v177');   // page 1 → reload, attempts=1
    shellFns(env).updateAndReload('v177');   // page 2 → reload, attempts=2
    shellFns(env).updateAndReload('v177');   // page 3 → suppress + log once
    const reloads = env.reloads;
    assert.ok(reloads > 0 && reloads <= 3, 'at most three automatic reloads');
    assert.equal(env.logs.length, 1, 'logged once on the suppress transition');
    assert.match(env.logs[0], /shell update attempts exhausted at v177/);
    shellFns(env).updateAndReload('v177');   // page 4 → silent
    assert.equal(env.reloads, reloads, 'silence after exhaustion');
    assert.equal(env.logs.length, 1, 'no second log for the same version');
  });
});

// ---------------------------------------------------------------------------
// Quota reset labels (2026-11-11): a reset that is NOT today names the day —
// "tomorrow HH:MM", short weekday (2-6 days out), "D MMM HH:MM" (7+ days);
// same-day stays the time-only form. The time suffix is whatever the existing
// toLocaleTimeString call renders on this machine (may carry am/pm), so the
// day-PREFIX is what these assertions pin. The tomorrow/+3d/+8d cases cannot
// pass against the pre-v218 time-only adapter — they are the can-fail proof.
// ---------------------------------------------------------------------------

describe('quota reset label names the day when the reset is not today', () => {
  /** One worker, one quota window resetting at `resetsAt` → adapted `resets`. */
  function adaptedResets(resetsAt: Date): unknown {
    const api = settingsFns(makeEnv());
    const out = api.adaptSettingsSnapshot({
      ok: true,
      summary: {},
      workers: [{
        id: 'agy', name: 'agy', enabled: true,
        quota: {
          available: true, source: 'provider-api', confidence: 'measured',
          measured_at: new Date().toISOString(), stale: false,
          windows: [{ label: '5h', used_pct: 100, resets_at: resetsAt.toISOString(), pool: null }],
        },
      }],
    });
    const quota = out[0].quota as { windows: Array<{ resets: unknown }> };
    return quota.windows[0].resets;
  }

  /** Same calendar day as "now", at the current clock time (seconds dropped). */
  function todayAtCurrentClock(): Date {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes());
  }

  /** `days` calendar days from today, same clock time. */
  function daysOutAtCurrentClock(days: number): Date {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, now.getHours(), now.getMinutes());
  }

  it('a same-day reset stays the time-only form', () => {
    const resets = adaptedResets(todayAtCurrentClock());
    assert.match(String(resets), /^\d{2}:\d{2}(?: ?[ap]m\.?)?$/i);
  });

  it('a reset tomorrow reads "tomorrow HH:MM"', () => {
    const resets = adaptedResets(daysOutAtCurrentClock(1));
    assert.match(String(resets), /^tomorrow \d{2}:\d{2}(?: ?[ap]m\.?)?$/i);
  });

  it('a reset 3 days out reads "Ddd HH:MM"', () => {
    const resets = adaptedResets(daysOutAtCurrentClock(3));
    assert.match(String(resets), /^[A-Z][a-z]{2} \d{2}:\d{2}(?: ?[ap]m\.?)?$/i);
  });

  it('a reset 8 days out reads "D MMM HH:MM"', () => {
    const resets = adaptedResets(daysOutAtCurrentClock(8));
    assert.match(String(resets), /^\d{1,2} [A-Z][a-z]{2} \d{2}:\d{2}(?: ?[ap]m\.?)?$/i);
  });

  it('a missing or invalid resets_at adapts to null', () => {
    const api = settingsFns(makeEnv());
    const body = {
      ok: true, summary: {},
      workers: [{
        id: 'agy', name: 'agy', enabled: true,
        quota: {
          available: true, source: 'provider-api', confidence: 'measured',
          measured_at: new Date().toISOString(), stale: false,
          windows: [{ label: '5h', used_pct: 100, resets_at: null, pool: null }],
        },
      }],
    };
    const quota = api.adaptSettingsSnapshot(body)[0].quota as { windows: Array<{ resets: unknown }> };
    assert.equal(quota.windows[0].resets, null);
  });
});
