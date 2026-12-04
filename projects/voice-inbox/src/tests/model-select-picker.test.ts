/**
 * Model-select picker tests (operator model select, 2026-11-13, WP-G):
 * the composer chip + the cascading sheet + the "Your pick" provenance line,
 * sliced from public/app.js and executed against a stubbed DOM
 * (answer-provenance / phone-fixes idiom: execute the REAL function source,
 * never a hand copy).
 *
 * Pins the brief's behaviour:
 *   - chip: Auto when no pick; the pinned prefix joined with the middle dot
 *     (cli / cli · model / cli · model · effort) as display labels; the
 *     aria label; a successful pick through the sheet repaints the chip;
 *   - sheet: the openStopConfirmSheet scrim/sheet/sheetTrigger idiom; a
 *     cascade one level at a time (assistant → model → effort) with Auto
 *     first on every level; Auto at level N writes the envelope WITHOUT
 *     that level's key (Auto at level 1 clears to null); an option pick
 *     advances to the next level; the roster comes from the settings cache
 *     only (a cold cache fills once — never a second roster read); status
 *     marks never exclude; the sheet is SILENT about switch latency
 *     (operator decision 3);
 *   - write path: PUT with the exact envelope per level; success updates
 *     the conv + closes; failure keeps the sheet open with a plain notice;
 *   - provenance line: 'Your pick' row in the expanded details only, with
 *     the operator/overridden copy, own-key lookup, fail-open to the
 *     serving model name, absent word ⇒ no row;
 *   - shell bump: SHELL_VERSION/SHELL_CACHE parity + the changelog line
 *     immediately above the new SHELL_CACHE line.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const SW_SRC = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');

/** sliceFn + the async walk-back (steer-queue-ui harness rule 1). */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

interface FakeNode {
  tag: string;
  props: Record<string, unknown>;
  children: unknown[];
  className?: string;
  textContent: string;
  hidden?: boolean;
  setAttribute(name: string, v: unknown): void;
  getAttribute(name: string): string | null;
  addEventListener(kind: string, fn: (e?: unknown) => void): void;
  focus(): void;
  replaceChildren(...kids: unknown[]): void;
  append(...kids: unknown[]): void;
  [key: string]: unknown;
}

/** Minimal fake h(): props copied onto the node (onclick/aria/hidden
 *  usable), children kept in order, setAttribute + textContent live.
 *  attrs=null is legal at call sites (the details rows use h('p', null, …)). */
function fakeH(tag: string, props: Record<string, unknown> | null = {}, ...children: unknown[]): FakeNode {
  const p: Record<string, unknown> = props || {};
  const el: FakeNode = {
    tag,
    props: { ...p },
    children: [],
    textContent: '',
    setAttribute(name: string, v: unknown) { this.props[name] = v; this[name] = v; },
    getAttribute(name: string) { return this[name] !== undefined ? String(this[name]) : null; },
    addEventListener(kind: string, fn: (e?: unknown) => void) {
      const key = 'on' + kind;
      (this as Record<string, unknown>)[key] = fn;
    },
    focus() {},
    replaceChildren(...kids: unknown[]) { this.children = kids; },
    append(...kids: unknown[]) { this.children.push(...kids); },
  };
  for (const [k, v] of Object.entries(p)) {
    if (k === 'class') el.className = v as string;
    else (el as unknown as Record<string, unknown>)[k] = v;
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.children.push(c);
  // DOM semantics: an element whose children are all text has that text as
  // its textContent (the real h() builds spans of label strings).
  if (el.children.length && el.children.every((c) => typeof c === 'string')) {
    el.textContent = (el.children as string[]).join('');
  }
  return el;
}

function walkAll(node: unknown, acc: FakeNode[] = []): FakeNode[] {
  if (!node || typeof node !== 'object') return acc;
  const n = node as FakeNode;
  acc.push(n);
  for (const c of n.children || []) walkAll(c, acc);
  return acc;
}

function findBy(root: FakeNode, className: string): FakeNode | null {
  return walkAll(root).find((n) => typeof n.className === 'string' && n.className.split(/\s+/).includes(className)) || null;
}

function findAllBy(root: FakeNode, className: string): FakeNode[] {
  return walkAll(root).filter((n) => typeof n.className === 'string' && n.className.split(/\s+/).includes(className));
}

function textOf(node: FakeNode): string {
  let out = '';
  const go = (n: FakeNode) => {
    if (typeof n.textContent === 'string' && n.textContent && !n.children.length) out += n.textContent;
    for (const c of n.children || []) {
      if (typeof c === 'string') out += c;
      else go(c as FakeNode);
    }
  };
  go(node);
  return out;
}

/** The REAL display collaborators, extracted like answer-provenance does. */
function displaySlices(): string {
  const plainWorkerSlice = sliceFn(APP_SRC, 'plainWorkerLabel');
  const wmStart = APP_SRC.indexOf('function workerModelShown(');
  const wmEnd = APP_SRC.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const workerModelSlice = APP_SRC.slice(wmStart, wmEnd);
  const splitStart = APP_SRC.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const splitEnd = APP_SRC.indexOf('\nfunction ', APP_SRC.indexOf('function splitModelEffort(') + 1);
  const splitSlice = APP_SRC.slice(splitStart, splitEnd);
  const modelDisplaySlice = sliceFn(APP_SRC, 'modelDisplay');
  const prettifySlice = sliceFn(APP_SRC, 'prettifyModelName');
  return `${plainWorkerSlice}\n${workerModelSlice}\n${splitSlice}\n${modelDisplaySlice}\n${prettifySlice}`;
}

// ---------------------------------------------------------------------------
// The chip: manualSelectChipLabel + composerModelChip
// ---------------------------------------------------------------------------

interface ChipApi {
  manualSelectChipLabel: (sel: unknown) => string;
  composerModelChip: (holder: { conv?: unknown }, onChange?: (sel: unknown) => void) => FakeNode;
  sheetCalls: Array<{ conv: unknown; opts: { onPicked?: (sel: unknown) => void } | undefined }>;
}

function chipApi(): ChipApi {
  const labelSlice = sliceFn(APP_SRC, 'manualSelectChipLabel');
  const chipSlice = sliceFn(APP_SRC, 'composerModelChip');
  const sheetCalls: ChipApi['sheetCalls'] = [];
  const openModelSelectSheet = (conv: unknown, opts?: { onPicked?: (sel: unknown) => void }) => {
    sheetCalls.push({ conv, opts });
  };
  const factory = new Function(
    'h', 'openModelSelectSheet',
    `${displaySlices()}\n${labelSlice}\n${chipSlice}\n; return { manualSelectChipLabel, composerModelChip };`,
  );
  const api = factory(fakeH, openModelSelectSheet) as ChipApi;
  return { ...api, sheetCalls };
}

describe('model select chip (WP-G)', () => {
  it('labels Auto when there is no pick (no conv, pickless conv, non-object pick)', () => {
    const api = chipApi();
    assert.equal(api.manualSelectChipLabel(null), 'Auto');
    assert.equal(api.manualSelectChipLabel(undefined), 'Auto');
    assert.equal(api.manualSelectChipLabel({}), 'Auto');
    assert.equal(api.manualSelectChipLabel('nonsense'), 'Auto');
    const holder = { conv: { conversation_id: 'c1' } };
    const chip = api.composerModelChip(holder);
    const label = findBy(chip, 'composer-model-chip-label');
    assert.ok(label, 'the chip carries a label span');
    assert.equal(label.textContent, 'Auto', 'an unpinned conversation reads Auto');
  });

  it('derives the prefix label for all three prefix shapes, as display labels', () => {
    const api = chipApi();
    assert.equal(api.manualSelectChipLabel({ cli: 'zclaude' }), 'Z-Claude',
      'a cli-only pick shows the plain helper label, never the raw token');
    assert.equal(api.manualSelectChipLabel({ cli: 'claude', model: 'claude-opus-5-5' }),
      'Claude · Opus 5.5', 'cli · model, the model through modelDisplay');
    const three = api.manualSelectChipLabel({ cli: 'agy', model: 'gemini-3.8-flash-high', effort: 'high' });
    assert.ok(three.startsWith('Antigravity · '), 'the cli prefix comes first');
    assert.ok(three.endsWith(' · high'), 'the effort word rides last');
    assert.equal(three.split(' · ').length, 3, 'three prefix parts joined by the middle dot');
    // Prefix tolerance: a pick without cli (the endpoint never writes one)
    // still reads Auto rather than a bare model name.
    assert.equal(api.manualSelectChipLabel({ model: 'solo' }), 'Auto');
  });

  it('carries the pinned aria label and opens the sheet on tap', () => {
    const api = chipApi();
    const conv = { conversation_id: 'vi-0123456789abcdef', manual_select: { cli: 'zclaude' } };
    const chip = api.composerModelChip({ conv });
    assert.equal(chip.getAttribute('aria-label'),
      'Model for this conversation: Z-Claude — tap to change',
      'the aria label names the CURRENT pick');
    fire(chip);
    assert.equal(api.sheetCalls.length, 1, 'one tap opens one sheet');
    assert.equal(api.sheetCalls[0].conv, conv, 'the sheet gets the holder conv, never a copy');
  });

  it('a successful sheet pick repaints the chip label and aria', () => {
    const api = chipApi();
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    const chip = api.composerModelChip({ conv });
    assert.equal(findBy(chip, 'composer-model-chip-label')!.textContent, 'Auto');
    fire(chip);
    const onPicked = api.sheetCalls[0].opts?.onPicked;
    assert.ok(onPicked, 'the chip hands the sheet a repaint hook');
    onPicked!({ cli: 'claude', model: 'claude-opus-5-5', effort: 'medium' });
    const label = findBy(chip, 'composer-model-chip-label')!;
    assert.equal(label.textContent, 'Claude · Opus 5.5 · medium');
    assert.equal(chip.getAttribute('aria-label'),
      'Model for this conversation: Claude · Opus 5.5 · medium — tap to change');
  });
});

// ---------------------------------------------------------------------------
// The sheet: openModelSelectSheet
// ---------------------------------------------------------------------------

/** Adapted-shape roster fixture (what adaptSettingsSnapshot hands the sheet). */
function rosterFixture() {
  return [
    {
      id: 'claude', enabled: true, statusKind: 'ready', statusText: 'Ready',
      models: [
        { id: 'claude-opus-5-5', name: 'Opus 5.5', free: false, enabled: true, retired: false, limitedUntil: null, limited: null },
        { id: 'claude-haiku-5-5', name: 'Haiku 5.5', free: false, enabled: false, retired: false, limitedUntil: null, limited: null },
        { id: 'claude-old-1', name: 'Old one', free: false, enabled: true, retired: true, limitedUntil: null, limited: null },
      ],
      efforts: ['low', 'medium', 'high'],
    },
    {
      id: 'agy', enabled: true, statusKind: 'cooling', statusText: 'Cooling down',
      models: [
        { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash', free: true, enabled: true, retired: false,
          limitedUntil: new Date(Date.now() + 3600e3).toISOString(), limited: 'tomorrow 05:30' },
      ],
      efforts: [], // tunable-none worker — level 3 offers only Auto
    },
    {
      id: 'devin', enabled: false, statusKind: 'ready', statusText: 'Ready',
      models: [], efforts: [],
    },
    {
      id: 'zclaude', enabled: true, statusKind: 'manual-only', statusText: 'Only when picked',
      models: [], efforts: [],
    },
  ];
}

interface ApiCall { path: string; init: { method?: string; body?: string } }

interface SheetApi {
  openModelSelectSheet: (conv: unknown, opts?: { onPicked?: (sel: unknown) => void }) => void;
  state: { settingsModels: unknown };
  calls: ApiCall[];
  closes: number;
  sheet: () => FakeNode | null;
}

function sheetApi(fixture: {
  settingsModels?: unknown;
  putImpl?: (env: unknown) => unknown;
}): SheetApi {
  const state = { settingsModels: fixture.settingsModels === undefined ? rosterFixture() : fixture.settingsModels };
  const calls: ApiCall[] = [];
  const closes: { n: number } = { n: 0 };
  const apiImpl = (path: string, init: ApiCall['init'] = {}) => {
    calls.push({ path, init });
    if (path === '/settings/models') return Promise.resolve({ ok: true, workers: rosterFixture() });
    if (init.method === 'PUT') {
      const env = JSON.parse(init.body || '{}').manual_select;
      const res = fixture.putImpl ? fixture.putImpl(env) : { ok: true, manual_select: env };
      return Promise.resolve(res);
    }
    return Promise.resolve({ ok: true });
  };
  const adaptSettingsSnapshot = (body: { workers: unknown[] }) => body.workers;
  const closeSheet = () => { closes.n += 1; };
  const armSheetKeyboard = () => {};
  const doc = {
    body: fakeH('body'),
    activeElement: null,
  };
  const factory = new Function(
    'h', 'document', 'state', 'api', 'adaptSettingsSnapshot',
    'sheetEl', 'scrimEl', 'sheetTrigger', 'closeSheet', 'armSheetKeyboard',
    `${sliceFn(APP_SRC, 'plainWorkerLabel')}\n${sliceFn(APP_SRC, 'openModelSelectSheet')}\n; return { openModelSelectSheet };`,
  );
  const api = factory(fakeH, doc, state, apiImpl, adaptSettingsSnapshot,
    null, null, null, closeSheet, armSheetKeyboard) as
    { openModelSelectSheet: SheetApi['openModelSelectSheet'] };
  return {
    ...api,
    state,
    calls,
    get closes() { return closes.n; },
    sheet: () => doc.body.children[doc.body.children.length - 1] as FakeNode | null,
  };
}

/** Buttons of the sheet's level body, in order (Auto first). */
function levelRows(sheet: FakeNode): FakeNode[] {
  const body = findBy(sheet, 'model-select-levels');
  assert.ok(body, 'the sheet carries a level body');
  return (body.children as FakeNode[]).filter((c) => c.tag === 'button');
}

/** A row's full label text (buttons nest spans, so raw textContent is ''). */
function rowText(row: FakeNode): string {
  return textOf(row);
}

/** Fire a node's click handler (the fake stores the onclick prop directly). */
function fire(node: FakeNode): void {
  const fn = node.onclick as (() => void) | undefined;
  assert.ok(typeof fn === 'function', 'the node carries a click handler');
  fn.call(node);
}

/** Fire + await — the write path is async. */
async function fireAsync(node: FakeNode): Promise<void> {
  const fn = node.onclick as (() => unknown) | undefined;
  assert.ok(typeof fn === 'function', 'the node carries a click handler');
  await fn.call(node);
}

async function tick(): Promise<void> {
  await new Promise((r) => setImmediate(r));
}

describe('model select sheet (WP-G)', () => {
  it('opens on the assistant level from the settings cache — no second roster read', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.openModelSelectSheet(conv);
    const sheet = s.sheet()!;
    assert.equal(sheet.className, 'sheet', 'the sheet mounts the .sheet idiom');
    const rows = levelRows(sheet);
    assert.equal(rowText(rows[0]), 'Auto', 'Auto sits first on every level');
    const labels = rows.map(rowText);
    assert.ok(labels.some((t) => t.includes('Antigravity')), 'the enabled workers are listed');
    assert.ok(!labels.some((t) => t.includes('Devin')), 'a toggled-off worker is gated out');
    assert.equal(s.calls.filter((c) => c.path === '/settings/models').length, 0,
      'a warm cache is read, never re-fetched');
  });

  it('a cli pick advances to models — retired and prefs-disabled rows excluded', () => {
    const s = sheetApi({});
    s.openModelSelectSheet({ conversation_id: 'c1' });
    const claudeRow = levelRows(s.sheet()!).find((r) => rowText(r).includes('Claude'))!;
    fire(claudeRow);
    const rows = levelRows(s.sheet()!).map(rowText);
    assert.ok(rows.some((t) => t.includes('Opus 5.5')), 'live models list');
    assert.ok(!rows.some((t) => t.includes('Old one')), 'deprecated rows are excluded');
    assert.ok(!rows.some((t) => t.includes('Haiku 5.5')), 'prefs-disabled rows are excluded');
    assert.equal(rows[0], 'Auto', 'Auto still first');
  });

  it('a model pick advances to effort — and a tunable-none worker offers only Auto', () => {
    const s = sheetApi({});
    s.openModelSelectSheet({ conversation_id: 'c1' });
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Claude'))!);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Opus 5.5'))!);
    const rows = levelRows(s.sheet()!).map(rowText);
    assert.deepEqual(rows, ['Auto', 'low', 'medium', 'high'], 'the worker effort vocabulary, Auto first');

    const s2 = sheetApi({});
    s2.openModelSelectSheet({ conversation_id: 'c1' });
    fire(levelRows(s2.sheet()!).find((r) => rowText(r).includes('Antigravity'))!);
    fire(levelRows(s2.sheet()!).find((r) => rowText(r).includes('Gemini 3.8 Flash'))!);
    const rows2 = levelRows(s2.sheet()!).map(rowText);
    assert.deepEqual(rows2, ['Auto'], 'tunable-none: only Auto at level 3');
  });

  it('Auto at each level writes the envelope WITHOUT that level key (level 1 clears to null)', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.openModelSelectSheet(conv);
    await fireAsync(levelRows(s.sheet()!)[0]);
    assert.deepEqual(JSON.parse(s.calls[0].init.body as string).manual_select, null, 'Auto at level 1 clears the pick');
    assert.equal(s.closes, 1, 'a resolved level closes the sheet');
    assert.equal(conv.manual_select, null, 'the conv object is updated');
  });

  it('Auto at levels 2 and 3 writes the cli / cli+model prefixes', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.openModelSelectSheet(conv);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Claude'))!);
    await fireAsync(levelRows(s.sheet()!)[0]);
    assert.deepEqual(JSON.parse(s.calls[0].init.body as string).manual_select, { cli: 'claude' },
      'Auto at level 2 keeps the cli prefix only');

    const s2 = sheetApi({});
    const conv2: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c2' };
    s2.openModelSelectSheet(conv2);
    fire(levelRows(s2.sheet()!).find((r) => rowText(r).includes('Claude'))!);
    fire(levelRows(s2.sheet()!).find((r) => rowText(r).includes('Opus 5.5'))!);
    await fireAsync(levelRows(s2.sheet()!)[0]);
    assert.deepEqual(JSON.parse(s2.calls[0].init.body as string).manual_select, { cli: 'claude', model: 'claude-opus-5-5' },
      'Auto at level 3 keeps cli+model, no effort key');
    assert.equal(conv2.manual_select && (conv2.manual_select as { effort?: string }).effort, undefined,
      'no effort key rides the envelope');
  });

  it('the PUT carries the exact envelope for a full three-level pick', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.openModelSelectSheet(conv);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Claude'))!);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Opus 5.5'))!);
    await fireAsync(levelRows(s.sheet()!).find((r) => rowText(r) === 'medium')!);
    const put = s.calls[0];
    assert.equal(put.path, '/conversations/c1/model-select');
    assert.equal(put.init.method, 'PUT');
    assert.deepEqual(JSON.parse(put.init.body as string).manual_select,
      { cli: 'claude', model: 'claude-opus-5-5', effort: 'medium' });
    assert.equal(s.closes, 1);
    assert.equal((conv.manual_select as { effort?: string }).effort, 'medium');
  });

  it('availability marks, never excludes — cooling shows its label, manual-only says Only when picked', () => {
    const s = sheetApi({});
    s.openModelSelectSheet({ conversation_id: 'c1' });
    const rows = levelRows(s.sheet()!);
    const agy = rows.find((r) => rowText(r).includes('Antigravity'))!;
    assert.ok(rowText(agy).includes('Cooling down'), 'a cooling worker is marked, not excluded');
    const z = rows.find((r) => rowText(r).includes('Z-Claude'))!;
    assert.ok(rowText(z).includes('Only when picked'), 'manual_only carries its status label');
    assert.ok(rows.some((r) => rowText(r).includes('Antigravity')), 'the marked row still picks');
    fire(agy);
    const modelRows = levelRows(s.sheet()!);
    const flash = modelRows.find((r) => rowText(r).includes('Gemini 3.8 Flash'))!;
    assert.ok(flash, 'a future-limited model stays listed');
    assert.ok(rowText(flash).includes('free'), 'a free model is marked free');
    assert.ok(rowText(flash).includes('limited'), 'a future limited_until marks the row');
  });

  it('the sheet is SILENT about switch latency (operator decision 3)', () => {
    const s = sheetApi({});
    s.openModelSelectSheet({ conversation_id: 'c1' });
    const sheet = s.sheet()!;
    const all = textOf(sheet);
    assert.doesNotMatch(all, /cache|latency|warm|bust|second|delay/i,
      'no latency or cache caption anywhere in the sheet');
    // Advance one level and re-check — every level must stay silent.
    fire(levelRows(sheet).find((r) => rowText(r).includes('Claude'))!);
    assert.doesNotMatch(textOf(s.sheet()!), /cache|latency|warm|bust|second|delay/i);
  });

  it('a failed PUT keeps the sheet open with a plain notice', async () => {
    const s = sheetApi({ putImpl: () => Promise.reject({ status: 500, message: 'nope' }) });
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.openModelSelectSheet(conv);
    await fireAsync(levelRows(s.sheet()!)[0]);
    assert.equal(s.closes, 0, 'failure keeps the sheet open');
    const sheet = s.sheet()!;
    const notice = findBy(sheet, 'model-select-notice');
    assert.ok(notice, 'the notice slot exists');
    assert.equal(notice.hidden, false, 'the notice is shown');
    assert.ok(textOf(notice).includes('nope'), 'the notice carries the plain reason');
    assert.equal(conv.manual_select, undefined, 'a failed pick writes nothing');
  });

  it('a 401 shows no notice (the session layer owns expiry)', async () => {
    const s = sheetApi({ putImpl: () => Promise.reject({ status: 401, message: 'unauthorized' }) });
    s.openModelSelectSheet({ conversation_id: 'c1' });
    await fireAsync(levelRows(s.sheet()!)[0]);
    const notice = findBy(s.sheet()!, 'model-select-notice')!;
    assert.equal(notice.hidden, true, 'no notice on session expiry');
  });

  it('a cold cache fills ONCE from the settings endpoint and renders the roster', async () => {
    const s = sheetApi({ settingsModels: null });
    s.openModelSelectSheet({ conversation_id: 'c1' });
    await tick();
    assert.equal(s.calls.filter((c) => c.path === '/settings/models').length, 1,
      'exactly one fill, never a second roster read');
    const labels = levelRows(s.sheet()!).map(rowText);
    assert.ok(labels.some((t) => t.includes('Antigravity')), 'the roster arrived into level 1');
  });
});

// ---------------------------------------------------------------------------
// The provenance line: answerProvenanceRow's 'Your pick' row
// ---------------------------------------------------------------------------

interface ProvApi {
  answerProvenanceRow: (task: unknown) => FakeNode | null;
}

function provenanceApi(): ProvApi {
  const routingSlice = sliceFn(APP_SRC, 'answerRoutingLine');
  const provSlice = sliceFn(APP_SRC, 'answerProvenanceRow');
  const strokeIconStub = () => ({ tag: 'svg', icon: true });
  const factory = new Function(
    'h', 'strokeIcon', 'navigate',
    `${displaySlices()}\n${routingSlice}\n${provSlice}\n; return { answerProvenanceRow };`,
  );
  return factory(fakeH, strokeIconStub, (() => {}) as unknown) as ProvApi;
}

function detailsText(row: FakeNode): string {
  const details = row.children[1] as FakeNode;
  return textOf(details);
}

function collapsedText(row: FakeNode): string {
  return textOf(row.children[0] as FakeNode);
}

describe('the Your pick provenance line (WP-G)', () => {
  const base = {
    worker_cli: 'claude',
    worker_model: 'claude-opus-5-5',
    worker_effort: null,
    task_id: 'vi-0123456789abcdef',
  };

  it('operator: You asked for <X> and it answered, from the task snapshot', () => {
    const api = provenanceApi();
    const row = api.answerProvenanceRow({
      ...base,
      router_operator_select: 'operator',
      manual_select: JSON.stringify({ cli: 'zclaude' }),
    });
    assert.ok(row, 'the chip renders');
    const text = detailsText(row);
    assert.ok(text.includes('Your pick'), 'the row label');
    assert.ok(text.includes('You asked for Z-Claude and it answered'),
      'the cli-only pick reads through plainWorkerLabel');
    assert.ok(!collapsedText(row).includes('Your pick'), 'never on the collapsed chip');
  });

  it('overridden: You asked for <X>; <serving> answered instead', () => {
    const api = provenanceApi();
    const row = api.answerProvenanceRow({
      ...base,
      router_operator_select: 'overridden',
      manual_select: JSON.stringify({ cli: 'agy', model: 'gemini-3.8-flash-high', effort: 'high' }),
    })!;
    const text = detailsText(row);
    assert.ok(/You asked for .+ answered instead/.test(text), 'the overridden copy');
    assert.ok(text.includes('Opus 5.5'), 'the serving model names itself');
  });

  it('fail-open: an unreadable snapshot uses the serving model for both', () => {
    const api = provenanceApi();
    for (const bad of ['not-json', 'null', '42', '{"cli":"zclaude"}'.slice(0, 6)]) {
      const row = api.answerProvenanceRow({
        ...base, router_operator_select: 'operator', manual_select: bad,
      })!;
      assert.ok(row, 'the chip still renders');
      assert.ok(detailsText(row).includes('You asked for Opus 5.5 and it answered'),
        `fail-open copy for unreadable snapshot ${JSON.stringify(bad)}`);
    }
  });

  it('absent word ⇒ no row; an inherited key is not a hit (own-key lookup)', () => {
    const api = provenanceApi();
    const plain = api.answerProvenanceRow({ ...base })!;
    assert.ok(!textOf(plain).includes('Your pick'), 'no word, no row');
    const inherited = api.answerProvenanceRow(
      Object.assign(Object.create({ router_operator_select: 'operator' }), base),
    )!;
    assert.ok(!textOf(inherited).includes('Your pick'), 'an inherited key never mints the row');
  });
});

// ---------------------------------------------------------------------------
// Shell bump
// ---------------------------------------------------------------------------

describe('shell bump (WP-G)', () => {
  it('SHELL_VERSION parity + the changelog line immediately above SHELL_CACHE', () => {
    const appVersion = /const SHELL_VERSION = '(v\d+)'/.exec(APP_SRC)?.[1];
    const swVersion = /const SHELL_CACHE = 'voice-inbox-shell-(v\d+)'/.exec(SW_SRC)?.[1];
    assert.ok(appVersion && swVersion, 'both version markers exist');
    assert.equal(appVersion, swVersion, 'SHELL_VERSION parity');
    assert.ok(Number(appVersion.slice(1)) > 226, 'the bump moved past v226');
    const lines = SW_SRC.split('\n');
    const cacheIdx = lines.findIndex((l) => l.includes("const SHELL_CACHE = 'voice-inbox-shell-"));
    const above = lines[cacheIdx - 1];
    assert.match(above, new RegExp('^// ' + appVersion + ': .+ \\(app\\.js, sw\\.js\\)\\.$'),
      'the changelog line sits immediately above the new SHELL_CACHE line');
    const logged = [...SW_SRC.matchAll(/^\/\/ v(\d+):/gm)].map((m) => Number(m[1]));
    assert.equal(Math.max(...logged), Number(swVersion.slice(1)),
      'the new version is the largest logged');
  });
});
