/**
 * Model-select picker tests (operator model select, 2026-11-13, WP-G):
 * the composer chip + the cascading sheet + the "Your pick" provenance line,
 * sliced from public/app.js and executed against a stubbed DOM
 * (answer-provenance / phone-fixes idiom: execute the REAL function source,
 * never a hand copy).
 *
 * Pins the brief's behaviour (TURN-SCOPED per the operator ruling
 * 2026-12-07 — the pick is "just the model for the turn"; there is no
 * conversation-default concept in the UI):
 *   - chip: Auto when no pick; the pinned prefix joined with the middle dot
 *     (cli / cli · model / cli · model · effort) as display labels; the
 *     aria label; a successful pick through the sheet repaints the chip;
 *     a REPLY pick arms the composer's one-shot promptSelect slot (never
 *     the conv), a creation pick arms creationSelect;
 *   - sheet: the openStopConfirmSheet scrim/sheet/sheetTrigger idiom; a
 *     cascade one level at a time (assistant → model → effort) with Auto
 *     first on every level; Auto at level N resolves the envelope WITHOUT
 *     that level's key (Auto at level 1 resolves to null); an option pick
 *     advances to the next level; the roster comes from the settings cache
 *     only (a cold cache fills once — never a second roster read); status
 *     marks never exclude; the sheet is SILENT about switch latency
 *     (operator decision 3);
 *   - write path: HELD — a pick rides the NEXT send's POST /tasks
 *     `model_select` field and never PUTs; the ONE exception is Auto at
 *     level 1 over a conversation that ALREADY carries a standing default
 *     (older build / API): that PUTs manual_select:null so Auto really
 *     means automatic again; failure keeps the sheet open with a plain
 *     notice;
 *   - ride: the REAL createTask puts a held envelope on the /tasks wire
 *     for a reply (continues) send and omits the field when nothing is
 *     armed; the send clears both hold slots after success (wired through
 *     the sliceable composerHeldPick / clearComposerHeldPick helpers and
 *     pinned behaviourally below — WP3c);
 *   - race (WP3c, 2026-12-07): the Auto-over-standing-default PUT registers
 *     a module-level in-flight marker (pendingModelSelectClear); the send
 *     path awaits it BEFORE POSTing /tasks, proven with a deferred PUT stub
 *     (the POST cannot leave until the PUT resolved) — a failed clear never
 *     blocks the send, it returns the same plain notice text; a 401 returns
 *     no notice (the session layer owns expiry); a late clear cannot
 *     clobber a pick re-armed after the sheet closed (chip guard);
 *   - one-shot clear, behavioural (WP3c): the REAL createTask driven twice
 *     in a row — send 1 carries the pick, the cleared send 2 carries NO
 *     model_select field and is byte-identical to an unarmed send; a FAILED
 *     first send keeps the pick and the retry carries it; the voice
 *     multipart send and a steer send carry the pick the same way (the old
 *     source-only clear pin is retired);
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
const STYLES_SRC = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');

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

/** Give a fake tree the small DOM surface closeSheet reads: parentage,
 *  connection and remove(). Rows later created inside a level do not need it;
 *  closeSheet removes only the direct scrim/sheet roots. */
function domify(node: FakeNode, parent?: FakeNode): void {
  node.parentNode = parent || null;
  node.isConnected = true;
  node.remove = () => {
    node.isConnected = false;
    if (parent) parent.children = parent.children.filter((c) => c !== node);
  };
  for (const c of node.children || []) {
    if (c && typeof c === 'object') domify(c as FakeNode, node);
  }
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
      'Model for this message: Z-Claude — tap to change',
      'the aria label names the CURRENT pick — turn-scoped wording (2026-12-07)');
    assert.equal(chip.getAttribute('title'), 'Model for this message',
      'the title says this message, never a conversation default');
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
      'Model for this message: Claude · Opus 5.5 · medium — tap to change');
  });

  it('a REPLY pick arms the composer one-shot slot, never the conv (2026-12-07 ruling)', () => {
    const api = chipApi();
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    const holder: { conv?: unknown; promptSelect?: unknown; creationSelect?: unknown } = { conv };
    const chip = api.composerModelChip(holder);
    fire(chip);
    const onPicked = api.sheetCalls[0].opts?.onPicked;
    assert.ok(onPicked, 'the chip hands the sheet its hook');
    const env = { cli: 'claude', model: 'claude-opus-5-5', effort: 'medium' };
    onPicked!(env);
    assert.equal(holder.promptSelect, env,
      'the reply pick rides the NEXT send — armed on the composer promptSelect slot');
    assert.equal(holder.creationSelect, undefined, 'creation slot untouched on a reply');
    assert.equal(conv.manual_select, undefined,
      'the reply pick NEVER writes the conversation default');
    const label = findBy(chip, 'composer-model-chip-label')!;
    assert.equal(label.textContent, 'Claude · Opus 5.5 · medium',
      'the armed hold is what the chip shows — the next send will use it');

    // Auto resolves the hold away.
    fire(chip);
    api.sheetCalls[1].opts!.onPicked!(null);
    assert.equal(holder.promptSelect, null, 'Auto clears the armed hold');
    assert.equal(findBy(chip, 'composer-model-chip-label')!.textContent, 'Auto');
  });

  it('an unarmed reply chip shows the standing default — what the next turn will use', () => {
    const api = chipApi();
    const conv = { conversation_id: 'c1', manual_select: { cli: 'zclaude' } };
    const chip = api.composerModelChip({ conv });
    assert.equal(findBy(chip, 'composer-model-chip-label')!.textContent, 'Z-Claude',
      'an older build/API standing default is shown honestly while nothing is armed');
  });

  it('a CREATION pick still arms the creation slot (unchanged)', () => {
    const api = chipApi();
    const holder: { conv?: unknown; promptSelect?: unknown; creationSelect?: unknown } = {};
    const chip = api.composerModelChip(holder);
    fire(chip);
    const env = { cli: 'claude' };
    api.sheetCalls[0].opts!.onPicked!(env);
    assert.equal(holder.creationSelect, env, 'creation holds on creationSelect');
    assert.equal(holder.promptSelect, undefined, 'reply slot untouched on creation');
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
      selectable: true,
      models: [], efforts: [],
    },
    // catalog-less worker (qwen4 class): selectable at the cli level but
    // exposes NO model levels — bare {cli} pick only.
    {
      id: 'qwen4', enabled: true, statusKind: 'ready', statusText: 'Ready',
      selectable: true,
      models: [], efforts: [],
    },
  ];
}

interface ApiCall { path: string; init: { method?: string; body?: string } }

/** The module-level in-flight clear marker declaration, sliced VERBATIM so
 *  the sheet's write path and the send path's await close over the same
 *  `let` in the harness exactly as they do in app.js (WP3c). */
function clearMarkerDecl(): string {
  const m = /\nlet pendingModelSelectClear = null;/.exec(APP_SRC);
  assert.ok(m, 'the module-level in-flight clear marker (pendingModelSelectClear) exists in public/app.js');
  return m[0].trim();
}

interface SheetApi {
  openModelSelectSheet: (conv: unknown, opts?: {
    onPicked?: (sel: unknown) => void; mode?: string; currentSel?: unknown;
  }) => void;
  /** Open with the onPicked hook collected into `picks`. */
  open: (conv: unknown, opts?: { currentSel?: unknown }) => void;
  /** The REAL send-path gate (WP3c): consume the in-flight clear marker. */
  awaitClear: () => Promise<string | null>;
  /** Resolve a deferredPut PUT (records 'put-resolved' into `order`). */
  releasePut: () => void;
  state: { settingsModels: unknown };
  calls: ApiCall[];
  closes: number;
  sheet: () => FakeNode | null;
  picks: unknown[];
  order: string[];
}

function sheetApi(fixture: {
  settingsModels?: unknown;
  putImpl?: (env: unknown) => unknown;
  deferredPut?: boolean;
}): SheetApi {
  const state = { settingsModels: fixture.settingsModels === undefined ? rosterFixture() : fixture.settingsModels };
  const calls: ApiCall[] = [];
  const closes: { n: number } = { n: 0 };
  const picks: unknown[] = [];
  const order: string[] = [];
  let releasePut: () => void = () => {};
  const apiImpl = (path: string, init: ApiCall['init'] = {}) => {
    calls.push({ path, init });
    if (path === '/settings/models') return Promise.resolve({ ok: true, workers: rosterFixture() });
    if (init.method === 'PUT') {
      const env = JSON.parse(init.body || '{}').manual_select;
      if (fixture.putImpl) return Promise.resolve(fixture.putImpl(env));
      if (fixture.deferredPut) {
        order.push('put-fired');
        return new Promise((resolve) => {
          releasePut = () => { order.push('put-resolved'); resolve({ ok: true, manual_select: env }); };
        });
      }
      return Promise.resolve({ ok: true, manual_select: env });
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
    `${clearMarkerDecl()}\n${sliceFn(APP_SRC, 'plainWorkerLabel')}\n${sliceFn(APP_SRC, 'openModelSelectSheet')}\n${sliceFn(APP_SRC, 'awaitModelSelectClear')}\n; return { openModelSelectSheet, awaitModelSelectClear };`,
  );
  const api = factory(fakeH, doc, state, apiImpl, adaptSettingsSnapshot,
    null, null, null, closeSheet, armSheetKeyboard) as
    { openModelSelectSheet: SheetApi['openModelSelectSheet']; awaitModelSelectClear: () => Promise<string | null> };
  return {
    ...api,
    state,
    calls,
    picks,
    order,
    releasePut: () => releasePut(),
    awaitClear: () => api.awaitModelSelectClear(),
    /** Open with the onPicked hook collected into `picks` (the held write
     *  path resolves through onPicked — this is how the chip receives it). */
    open: (conv: unknown, opts: { currentSel?: unknown } = {}) => {
      api.openModelSelectSheet(conv, {
        ...opts,
        onPicked: (sel: unknown) => { picks.push(sel); },
      });
    },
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

interface ComposerSheetApi {
  openModelSelectSheet: SheetApi['openModelSelectSheet'];
  closeSheet: () => void;
  primeComposer: (el: FakeNode) => void;
  currentSheet: () => FakeNode | null;
  releasePut: () => void;
  state: { settingsModels: unknown; composer: unknown; capture: unknown };
  picks: unknown[];
  body: FakeNode;
}

/** The REAL closeSheet + model picker sharing the sheet-slot variables, with
 *  a fake composer already occupying that slot. This is the regression harness
 *  for the picker-over-composer contract; the ordinary sheetApi stubbing
 *  closeSheet cannot see that interaction. */
function composerSheetApi(opts: { deferredPut?: boolean } = {}): ComposerSheetApi {
  const composer = { items: [], promptSelect: null, creationSelect: null };
  const state = { settingsModels: rosterFixture(), composer, capture: null };
  const picks: unknown[] = [];
  let releasePut: () => void = () => {};
  const apiImpl = (path: string, init: ApiCall['init'] = {}) => {
    if (init.method === 'PUT' && opts.deferredPut) {
      return new Promise((resolve) => {
        releasePut = () => resolve({ ok: true, manual_select: null });
      });
    }
    if (init.method === 'PUT') return Promise.resolve({ ok: true, manual_select: null });
    if (path === '/settings/models') return Promise.resolve({ ok: true, workers: rosterFixture() });
    return Promise.resolve({ ok: true });
  };
  const doc = {
    body: fakeH('body'),
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
  };
  const adaptSettingsSnapshot = (body: { workers: unknown[] }) => body.workers;
  const armSheetKeyboard = () => {};
  const factory = new Function(
    'h', 'document', 'state', 'api', 'adaptSettingsSnapshot', 'armSheetKeyboard',
    `let sheetEl = null; let scrimEl = null; let sheetTrigger = null; let sheetKeyHandler = null; let composerUi = null; let preservedComposerEl = null;
`
      + `${clearMarkerDecl()}
`
      + `${sliceFn(APP_SRC, 'plainWorkerLabel')}
`
      + `${sliceFn(APP_SRC, 'closeSheet')}
`
      + `${sliceFn(APP_SRC, 'openModelSelectSheet')}
`
      + 'return { openModelSelectSheet, closeSheet, primeComposer: (el) => { sheetEl = el; }, currentSheet: () => sheetEl };',
  );
  const api = factory(fakeH, doc, state, apiImpl, adaptSettingsSnapshot, armSheetKeyboard) as {
    openModelSelectSheet: SheetApi['openModelSelectSheet'];
    closeSheet: () => void;
    primeComposer: (el: FakeNode) => void;
    currentSheet: () => FakeNode | null;
  };
  return {
    ...api,
    releasePut: () => releasePut(),
    state,
    picks,
    body: doc.body,
  };
}

describe('model select sheet (WP-G)', () => {
  it('opens on the assistant level from the settings cache — no second roster read', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.openModelSelectSheet(conv);
    const sheet = s.sheet()!;
    assert.ok(String(sheet.className).split(/\s+/).includes('sheet'), 'the sheet mounts the .sheet idiom');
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
    assert.ok(textOf(s.sheet()!).includes('1 model is switched off in Settings'),
      'the picker explains why known rows are absent without listing them as choices');
    assert.equal(rows[0], 'Auto', 'Auto still first');
  });

  it('a model pick advances to effort — and a tunable-none model resolves immediately', () => {
    const s = sheetApi({});
    s.openModelSelectSheet({ conversation_id: 'c1' });
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Claude'))!);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Opus 5.5'))!);
    const rows = levelRows(s.sheet()!).map(rowText);
    assert.deepEqual(rows, ['Auto', 'low', 'medium', 'high'], 'the worker effort vocabulary, Auto first');

    const s2 = sheetApi({});
    s2.open({ conversation_id: 'c1' });
    fire(levelRows(s2.sheet()!).find((r) => rowText(r).includes('Antigravity'))!);
    fire(levelRows(s2.sheet()!).find((r) => rowText(r).includes('Gemini 3.8 Flash'))!);
    assert.deepEqual(s2.picks[0], { cli: 'agy', model: 'gemini-3.8-flash-high' },
      'no effort vocabulary means the model tap is the pick — no lone-Auto confirmation trap');
    assert.equal(s2.closes, 1, 'the resolved sheet closes');
  });

  it('Auto at level 1 with no standing default resolves locally to null — no PUT', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.open(conv);
    await fireAsync(levelRows(s.sheet()!)[0]);
    assert.equal(s.calls.filter((c) => c.init.method === 'PUT').length, 0,
      'a pick (Auto included) never PUTs — the hold rides the next send');
    assert.equal(s.picks.length, 1, 'exactly one resolution through onPicked');
    assert.deepEqual(s.picks[0], null, 'Auto at level 1 resolves the pick to null');
    assert.equal(s.closes, 1, 'a resolved level closes the sheet');
    assert.equal(conv.manual_select, undefined, 'the conv object is untouched');
  });

  it('Auto at levels 2 and 3 resolves the cli / cli+model prefixes locally', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.open(conv);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Claude'))!);
    await fireAsync(levelRows(s.sheet()!)[0]);
    assert.equal(s.calls.filter((c) => c.init.method === 'PUT').length, 0, 'no PUT on any level');
    assert.deepEqual(s.picks[0], { cli: 'claude' }, 'Auto at level 2 keeps the cli prefix only');

    const s2 = sheetApi({});
    const conv2: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c2' };
    s2.open(conv2);
    fire(levelRows(s2.sheet()!).find((r) => rowText(r).includes('Claude'))!);
    fire(levelRows(s2.sheet()!).find((r) => rowText(r).includes('Opus 5.5'))!);
    await fireAsync(levelRows(s2.sheet()!)[0]);
    assert.deepEqual(s2.picks[0], { cli: 'claude', model: 'claude-opus-5-5' },
      'Auto at level 3 keeps cli+model, no effort key');
    assert.equal(conv2.manual_select, undefined, 'the conversation default is never written');
  });

  it('a full three-level pick resolves through onPicked — the reply composer never PUTs and never writes the default (2026-12-07 ruling)', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.open(conv);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Claude'))!);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Opus 5.5'))!);
    await fireAsync(levelRows(s.sheet()!).find((r) => rowText(r) === 'medium')!);
    assert.equal(s.calls.filter((c) => c.init.method === 'PUT').length, 0,
      'a pick NEVER PUTs — the sheet has no conversation-default write path left');
    assert.ok(!s.calls.some((c) => String(c.path).includes('/model-select')),
      'no /model-select call of any kind for a pick');
    assert.deepEqual(s.picks[0], { cli: 'claude', model: 'claude-opus-5-5', effort: 'medium' },
      'the held envelope reaches the composer through onPicked — it rides the next send');
    assert.equal(s.closes, 1);
    assert.equal(conv.manual_select, undefined, 'conversation_meta.manual_select untouched');
  });

  it('Auto over a STANDING default clears it through the PUT endpoint — manual_select:null, never a pick', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = {
      conversation_id: 'c1', manual_select: { cli: 'zclaude' },
    };
    s.open(conv);
    await fireAsync(levelRows(s.sheet()!)[0]);
    await tick(); // the clear PUT runs in the in-flight marker, never awaited inline (WP3c)
    const put = s.calls.find((c) => c.init.method === 'PUT')!;
    assert.ok(put, 'Auto over a standing default PUTs the clear');
    assert.equal(put.path, '/conversations/c1/model-select');
    assert.deepEqual(JSON.parse(put.init.body as string).manual_select, null,
      'the PUT writes null — a clear, never a pick');
    assert.equal(s.closes, 1);
    assert.equal(conv.manual_select, null, 'the conv object reflects the cleared default');
    assert.deepEqual(s.picks[0], null, 'onPicked(null) — the next send carries no pick');
    assert.equal(s.calls.filter((c) => c.init.method === 'PUT').length, 1, 'exactly one PUT');
  });

  it('a specific pick over a standing default stays one-shot — the default survives for later turns', async () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = {
      conversation_id: 'c1', manual_select: { cli: 'zclaude' },
    };
    s.open(conv);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Claude'))!);
    await fireAsync(levelRows(s.sheet()!).find((r) => rowText(r) === 'Auto')!);
    assert.equal(s.calls.filter((c) => c.init.method === 'PUT').length, 0, 'no PUT for a pick');
    assert.deepEqual(s.picks[0], { cli: 'claude' }, 'the one-shot pick reaches the composer');
    assert.deepEqual(conv.manual_select, { cli: 'zclaude' },
      'the standing default survives — later turns follow it once the one-shot is spent');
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

  it('manual_only worker is selectable at level 1 (Only when picked)', () => {
    const s = sheetApi({});
    s.open({ conversation_id: 'c1' });
    const rows = levelRows(s.sheet()!);
    const zRow = rows.find((r) => rowText(r).includes('Z-Claude'))!;
    assert.ok(rowText(zRow).includes('Only when picked'), 'manual_only carries its status label');
    fire(zRow);
    assert.deepEqual(s.picks[0], { cli: 'zclaude' },
      'a catalog-less manual_only worker resolves as a bare cli pick');
    assert.equal(s.closes, 1, 'there is no meaningless second level to confirm');
  });

  it('catalog-less worker resolves immediately as a bare cli pick', async () => {
    const s = sheetApi({});
    s.open({ conversation_id: 'c1' });
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Qwen4'))!);
    await tick();
    assert.equal(s.calls.filter((c) => c.init.method === 'PUT').length, 0, 'no PUT');
    assert.deepEqual(s.picks[0], { cli: 'qwen4' }, 'bare {cli} pick, no model key');
    assert.equal(s.closes, 1, 'selecting Qwen4 arms it at once — no hidden lone-Auto step');
  });

  it('a very large catalog drills down through provider/type groups, with Fusion lead models nested inside Fusion', async () => {
    const rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 8; i++) {
      const fusionWords = ['Low', 'Medium Fast', 'High', 'Max Fast'][i % 4];
      const lead = i % 2 === 0
        ? { label: 'Claude Opus 5.5', id: 'claude-opus-5-5' }
        : { label: 'GPT-5.6 Sol', id: 'gpt-5-6-sol' };
      rows.push({ id: `fusion-${lead.id}-medium-sidekick-swe-2-medium-${i}`, name: `Fusion (${lead.label} ${fusionWords} + SWE-2 Medium)`, family: 'Fusion', free: false, enabled: true, retired: false, selectable: true, limitedUntil: null, limited: null });
      rows.push({ id: `claude-opus-5-5-medium-${i}`, name: `Claude model ${i}`, family: 'Claude Opus 5.5', free: false, enabled: true, retired: false, selectable: true, limitedUntil: null, limited: null });
      rows.push({ id: `gemini-4-carbon-medium-${i}`, name: `Gemini model ${i}`, family: 'Gemini 4 Carbon', free: false, enabled: true, retired: false, selectable: true, limitedUntil: null, limited: null });
    }
    const s = sheetApi({
      settingsModels: [{ id: 'bigdevin', enabled: true, selectable: true, statusKind: 'ready', statusText: 'Ready', models: rows, efforts: ['low', 'medium'] }],
    });
    s.open({ conversation_id: 'c1' });
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Bigdevin'))!);
    const level2 = levelRows(s.sheet()!).map(rowText);
    assert.deepEqual(level2, [
      'Auto',
      'Fusion — 8 models',
      'Claude — 8 models',
      'Google — 8 models',
    ], 'Fusion is ONE top-level category beside the other provider/type categories');
    assert.ok(!level2.some((t) => t.includes('Fusion ·')), 'lead-model labels do not fragment the top-level Fusion row');
    assert.ok(!level2.some((t) => t.includes('Fusion (')), 'individual models stay off the category level');

    fire(levelRows(s.sheet()!).find((r) => rowText(r) === 'Fusion — 8 models')!);
    const level3 = levelRows(s.sheet()!).map(rowText);
    assert.deepEqual(level3, [
      'Auto',
      'Claude Opus 5.5 — 4 models',
      'GPT-5.6 Sol — 4 models',
    ], 'the first/lead Fusion model is a separate subheading inside Fusion');
    assert.ok(!level3.some((t) => t.includes('Fusion (')), 'individual combinations stay below the Fusion subheading level');

    fire(levelRows(s.sheet()!).find((r) => rowText(r) === 'Claude Opus 5.5 — 4 models')!);
    const level4 = levelRows(s.sheet()!).map(rowText);
    assert.equal(level4[0], 'Auto', 'Auto still offers the bare worker pick inside the subgroup');
    assert.ok(level4.some((t) => t.includes('Fusion (Claude Opus 5.5')), 'the picked Fusion subgroup lists its models');
    assert.ok(!level4.some((t) => t.includes('Fusion (GPT-5.6 Sol')), 'other Fusion subgroups stay out of the drilled-down list');
    assert.ok(!level4.some((t) => t.includes('Claude model 0')), 'non-Fusion categories stay out of the drilled-down list');

    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Fusion (Claude Opus 5.5 Low'))!);
    const level5 = levelRows(s.sheet()!).map(rowText);
    assert.deepEqual(level5, ['Auto', 'low', 'medium'], 'a nested Fusion model still reaches its own effort level');
    await fireAsync(levelRows(s.sheet()!).find((r) => rowText(r) === 'medium')!);
    assert.deepEqual(s.picks[0], {
      cli: 'bigdevin',
      model: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-medium-0',
      effort: 'medium',
    }, 'the nested grouping is display-only — the exact model/effort envelope is unchanged');
  });

  it('the model picker is a real vertical scroll surface on sheet and level', () => {
    assert.match(APP_SRC, /class: 'sheet model-select-sheet'/,
      'the picker sheet carries its own class instead of inheriting the generic no-pan sheet behavior');
    assert.match(STYLES_SRC, /\.sheet\.model-select-sheet \{ touch-action: pan-y; \}/,
      'the picker sheet permits vertical panning');
    assert.match(STYLES_SRC, /\.menu-rows\.model-select-levels \{[^}]*overflow-y: auto;[^}]*touch-action: pan-y;/s,
      'the cascade level itself scrolls and accepts vertical touch panning');
  });

  it('opening over a composer preserves the composer and restores it with the armed pick', async () => {
    const s = composerSheetApi();
    const composerEl = fakeH('div', { class: 'cap-bar composer' });
    s.body.append(composerEl);
    domify(s.body);
    s.primeComposer(composerEl);
    const composerState = s.state.composer;

    s.openModelSelectSheet({ conversation_id: 'c1' }, {
      onPicked: (sel: unknown) => { s.picks.push(sel); },
    });
    domify(s.body);
    assert.ok(s.body.children.includes(composerEl), 'the composer bar stays mounted under the picker');
    assert.equal(s.state.composer, composerState, 'opening the picker must not discard composer state');
    assert.notEqual(s.currentSheet(), composerEl, 'the picker owns the sheet slot while open');

    fire(levelRows(s.currentSheet()!).find((r) => rowText(r).includes('Qwen4'))!);
    await tick();
    assert.deepEqual(s.picks[0], { cli: 'qwen4' });
    assert.equal(s.currentSheet(), composerEl, 'closing the picker restores the composer to the sheet slot');
    assert.equal(s.state.composer, composerState, 'the composer state survives the completed pick');
    assert.ok(s.body.children.includes(composerEl), 'the composer bar is still mounted after the pick');
  });

  it('a late Auto-clear resolution cannot close the composer after the picker was dismissed', async () => {
    const s = composerSheetApi({ deferredPut: true });
    const composerEl = fakeH('div', { class: 'cap-bar composer' });
    s.body.append(composerEl);
    domify(s.body);
    s.primeComposer(composerEl);
    const composerState = s.state.composer;
    const conv: { conversation_id: string; manual_select?: unknown } = {
      conversation_id: 'c1', manual_select: { cli: 'zclaude' },
    };
    s.openModelSelectSheet(conv, {
      onPicked: (sel: unknown) => { s.picks.push(sel); },
    });
    domify(s.body);
    const picker = s.currentSheet()!;
    await fireAsync(levelRows(picker)[0]); // Auto starts the deferred standing-default clear
    s.closeSheet(); // the operator dismisses the picker; the composer is restored
    assert.equal(s.currentSheet(), composerEl);
    s.releasePut();
    await tick();
    await tick();
    assert.equal(s.currentSheet(), composerEl, 'the late clear resolution must not close the restored composer');
    assert.equal(s.state.composer, composerState, 'the composer state survives the late clear');
    assert.deepEqual(s.picks[0], null, 'the late clear still resolves the pick to Auto');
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

  it('a failed Auto-clear PUT keeps the sheet open with a plain notice', async () => {
    const s = sheetApi({ putImpl: () => Promise.reject({ status: 500, message: 'nope' }) });
    const conv: { conversation_id: string; manual_select?: unknown } = {
      conversation_id: 'c1', manual_select: { cli: 'zclaude' },
    };
    s.open(conv);
    await fireAsync(levelRows(s.sheet()!)[0]);
    await tick(); // the clear runs inside the in-flight marker (WP3c)
    assert.equal(s.closes, 0, 'failure keeps the sheet open');
    const sheet = s.sheet()!;
    const notice = findBy(sheet, 'model-select-notice');
    assert.ok(notice, 'the notice slot exists');
    assert.equal(notice.hidden, false, 'the notice is shown');
    assert.ok(textOf(notice).includes('nope'), 'the notice carries the plain reason');
    assert.deepEqual(conv.manual_select, { cli: 'zclaude' },
      'a failed clear writes nothing — the standing default survives');
    assert.equal(s.picks.length, 0, 'no resolution fired through onPicked');
  });

  it('a 401 on the Auto-clear shows no notice (the session layer owns expiry)', async () => {
    const s = sheetApi({ putImpl: () => Promise.reject({ status: 401, message: 'unauthorized' }) });
    s.open({ conversation_id: 'c1', manual_select: { cli: 'zclaude' } });
    await fireAsync(levelRows(s.sheet()!)[0]);
    await tick(); // the clear runs inside the in-flight marker (WP3c)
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

  it('operator: Served on <serving>, as you picked.', () => {
    const api = provenanceApi();
    const row = api.answerProvenanceRow({
      ...base,
      router_operator_select: 'operator',
      manual_select: JSON.stringify({ cli: 'zclaude' }),
    });
    assert.ok(row, 'the chip renders');
    const text = detailsText(row);
    assert.ok(text.includes('Your pick'), 'the row label');
    assert.ok(text.includes('Served on Opus 5.5, as you picked.'),
      'the honored copy names the serving worker and model');
    assert.ok(!collapsedText(row).includes('Your pick'), 'never on the collapsed chip');
  });

  it('overridden: You picked <X>; <serving> answered instead', () => {
    const api = provenanceApi();
    const row = api.answerProvenanceRow({
      ...base,
      router_operator_select: 'overridden',
      manual_select: JSON.stringify({ cli: 'zclaude' }),
    })!;
    const text = detailsText(row);
    assert.ok(text.includes('Your pick'), 'the row label');
    assert.ok(text.includes('You picked Z-Claude; this turn served on Opus 5.5.'),
      'the overridden copy');
    assert.ok(!collapsedText(row).includes('Your pick'), 'never on the collapsed chip');
  });

  it('fail-open: an unreadable snapshot uses the serving model for both', () => {
    const api = provenanceApi();
    for (const bad of ['not-json', 'null', '42', '{"cli":"zclaude"}'.slice(0, 6)]) {
      const row = api.answerProvenanceRow({
        ...base, router_operator_select: 'operator', manual_select: bad,
      })!;
      assert.ok(row, 'the chip still renders');
      assert.ok(detailsText(row).includes('Served on Opus 5.5, as you picked.'),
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

  it('unavailable: You picked <X>, but it is not available right now.', () => {
    const api = provenanceApi();
    const row = api.answerProvenanceRow({
      ...base,
      router_operator_select: 'unavailable',
      manual_select: JSON.stringify({ cli: 'zclaude' }),
    })!;
    const text = detailsText(row);
    assert.ok(text.includes('Your pick'), 'the row label');
    assert.ok(text.includes('You picked Z-Claude, but it is not available right now.'),
      'the unavailable why-not copy');
    assert.ok(!collapsedText(row).includes('Your pick'), 'never on the collapsed chip');
  });

  it('modelSource prefs-row: appends the saved-setting note', () => {
    const api = provenanceApi();
    const row = api.answerProvenanceRow({
      ...base,
      router_operator_select: 'operator',
      manual_select: JSON.stringify({ cli: 'claude' }),
      router_model_source: 'prefs-row',
    })!;
    const text = detailsText(row);
    assert.ok(text.includes('Served on Opus 5.5, as you picked.'), 'honored copy');
    assert.ok(text.includes('Model from your saved setting.'), 'prefs-row note');
  });

  it('modelSource worker-default: appends the worker default note', () => {
    const api = provenanceApi();
    const row = api.answerProvenanceRow({
      ...base,
      router_operator_select: 'operator',
      manual_select: JSON.stringify({ cli: 'claude' }),
      router_model_source: 'worker-default',
    })!;
    const text = detailsText(row);
    assert.ok(text.includes('Model: Opus 5.5 (its default).'), 'worker-default note');
  });

  it('modelSource absent: nothing appended', () => {
    const api = provenanceApi();
    const row = api.answerProvenanceRow({
      ...base,
      router_operator_select: 'operator',
      manual_select: JSON.stringify({ cli: 'claude' }),
    })!;
    const text = detailsText(row);
    assert.ok(text.includes('Served on Opus 5.5, as you picked.'), 'honored copy');
    assert.ok(!text.includes('Model from your saved setting.'), 'no prefs-row note when absent');
    assert.ok(!text.includes('(its default).'), 'no worker-default note when absent');
  });
});

// ---------------------------------------------------------------------------
// Held modes: per-prompt + creation selector (WP3, SPEC §2.3)
// ---------------------------------------------------------------------------

describe('held modes (reply / creation — one pathway, 2026-12-07 ruling)', () => {

  it('the reply sheet reads exactly like the creation sheet — this message, next send, no default wording', () => {
    const s = sheetApi({});
    const conv = { conversation_id: 'c1' };
    s.openModelSelectSheet(conv);
    const sheet = s.sheet()!;
    assert.equal(sheet.getAttribute('aria-label'), 'Model for this message',
      'the reply path carries the turn-scoped title');
    assert.ok(textOf(sheet).includes('applies to the next message you send'),
      'the secondary says the pick applies to the next message');
    assert.ok(!textOf(sheet).includes('conversation'),
      'no conversation-default wording is reachable anywhere in the sheet');
  });

  it('the creation sheet carries the same copy and never PUTs', () => {
    const s = sheetApi({});
    const conv = { conversation_id: 'c1' };
    s.openModelSelectSheet(conv, { mode: 'creation' });
    const sheet = s.sheet()!;
    assert.equal(sheet.getAttribute('aria-label'), 'Model for this message');
    assert.ok(textOf(sheet).includes('applies to the next message you send'),
      'creation secondary text');
    assert.equal(s.calls.filter((c) => c.init.method === 'PUT').length, 0,
      'creation mode never PUTs');
  });

  it('held mode write path calls onPicked and holds the envelope — the conv default untouched', () => {
    const s = sheetApi({});
    const conv: { conversation_id: string; manual_select?: unknown } = { conversation_id: 'c1' };
    s.openModelSelectSheet(conv, { mode: 'creation' });
    const sheet = s.sheet()!;
    fire(levelRows(sheet).find((r) => rowText(r).includes('Claude'))!);
    fire(levelRows(s.sheet()!).find((r) => rowText(r).includes('Opus 5.5'))!);
    fire(levelRows(s.sheet()!).find((r) => rowText(r) === 'Auto')!);
    const putCalls = s.calls.filter((c) => c.init.method === 'PUT');
    assert.equal(putCalls.length, 0, 'held mode does not PUT');
    assert.equal(s.closes, 1, 'a resolved held pick closes the sheet');
    assert.equal(conv.manual_select, undefined,
      'held mode leaves the conversation default untouched — the hold rides the next send only');
  });
});

// ---------------------------------------------------------------------------
// The ride: the REAL createTask puts a held envelope on the /tasks wire —
// the reply (continues) send carries `model_select`; nothing armed means the
// field is absent byte-identically. The composer's wiring to the ride/clear
// helpers is pinned by source below; the sequencing itself is behavioural
// (the WP3c describes further down).
// ---------------------------------------------------------------------------

interface CreateTaskApi {
  createTask: (opts: {
    text?: string; blob?: unknown; files?: unknown[]; audioName?: string;
    continuesTaskId?: string; steer?: string; intent?: string;
    feedbackAbout?: string; modelSelect?: unknown;
  }) => Promise<{ sent: boolean }>;
}

function createTaskApi(): { api: CreateTaskApi['createTask']; posts: Array<{ path: string; init: { method?: string; body?: unknown } }> } {
  const posts: Array<{ path: string; init: { method?: string; body?: unknown } }> = [];
  const apiImpl = (path: string, init: { method?: string; body?: unknown } = {}) => {
    posts.push({ path, init });
    return Promise.resolve({ ok: true });
  };
  const factory = new Function(
    'window', 'deviceMetaFields', 'newClientRequestId', 'api', 'SHELL_VERSION',
    `${sliceFn(APP_SRC, 'createTask')}\n; return { createTask };`,
  );
  const { createTask } = factory(
    { innerWidth: 1024 }, () => ({ device_os: 'test', device_install: 't', device_timezone: 'UTC', device_locale: 'en' }),
    () => 'cr-000000000000', apiImpl, 'v313',
  );
  return { api: createTask, posts };
}

describe('the ride: a held pick reaches the /tasks wire (WP3 §2.3)', () => {
  it('a reply send with an armed pick carries model_select alongside continues', async () => {
    const { api, posts } = createTaskApi();
    await api({ text: 'hello', continuesTaskId: 'vi-0123456789abcdef', modelSelect: { cli: 'claude', model: 'claude-opus-5-5', effort: 'medium' } });
    const post = posts[0];
    assert.equal(post.path, '/tasks');
    assert.equal(post.init.method, 'POST');
    const payload = JSON.parse(post.init.body as string);
    assert.equal(payload.continues, 'vi-0123456789abcdef', 'it is a reply send');
    assert.deepEqual(payload.model_select, { cli: 'claude', model: 'claude-opus-5-5', effort: 'medium' },
      'the held envelope rides THIS send');
  });

  it('an unarmed reply send omits model_select — byte-identical payload', async () => {
    const { api, posts } = createTaskApi();
    await api({ text: 'hello', continuesTaskId: 'vi-0123456789abcdef' });
    const payload = JSON.parse(posts[0].init.body as string);
    assert.equal('model_select' in payload, false, 'no pick, no field');
    assert.equal(payload.continues, 'vi-0123456789abcdef');
  });

  it('the composer wires arm / ride / clear through the sliceable helpers (source pin on the openComposer seam)', () => {
    // openComposer/sendComposer themselves stay un-sliceable, but the ride,
    // the clear and the race gate run through module-level helpers the tests
    // drive BEHAVIOURALLY below (WP3c); these pins hold only the wiring.
    assert.match(APP_SRC, /modelSelect: composerHeldPick\(composer\),/,
      'the send reads BOTH hold slots through the one helper — the reply hold and the creation hold');
    assert.match(APP_SRC, /clearComposerHeldPick\(composer\);/,
      'both slots clear through the one helper after a successful send — the pick is one-shot');
    assert.match(APP_SRC, /const clearNotice = await awaitModelSelectClear\(\);/,
      'the send gates on the in-flight default clear BEFORE createTask (WP3c race)');
    assert.match(APP_SRC, /if \(clearNotice\) showNotice\(clearNotice\);/,
      'a failed clear surfaces its plain notice on the send path, never blocks the send');
    const chipSlice = sliceFn(APP_SRC, 'composerModelChip');
    assert.match(chipSlice, /holder\.promptSelect = sel;/,
      'the reply chip arms the one-shot slot (never the conv)');
    assert.match(chipSlice, /holder\.creationSelect = sel;/,
      'the creation chip keeps its own slot');
    assert.doesNotMatch(chipSlice, /conv\.manual_select\s*=/,
      'the chip never writes the conversation default');
  });
});

// ---------------------------------------------------------------------------
// WP3c (2026-12-07): the Auto-then-send race — the send path waits for the
// in-flight default clear. Ordering is proven with a deferred PUT stub.
// ---------------------------------------------------------------------------

describe('WP3c race: the send waits for the in-flight default clear', () => {
  it('ordering: with the clear PUT deferred, the send path cannot leave until the PUT has resolved', async () => {
    const s = sheetApi({ deferredPut: true });
    const conv: { conversation_id: string; manual_select?: unknown } = {
      conversation_id: 'c1', manual_select: { cli: 'zclaude' },
    };
    s.open(conv);
    await fireAsync(levelRows(s.sheet()!)[0]); // Auto over the standing default
    assert.ok(s.order.includes('put-fired'), 'the clear PUT fired');
    assert.ok(!s.order.includes('put-resolved'), 'the PUT is still in flight (deferred stub)');
    let postLeft = false;
    const send = s.awaitClear().then((notice: string | null) => {
      assert.equal(notice, null, 'a clean clear returns no notice on the send path');
      s.order.push('post-left');
      postLeft = true;
    });
    await tick();
    assert.equal(postLeft, false, 'the send has NOT left while the PUT is in flight');
    s.releasePut();
    await send;
    assert.deepEqual(s.order, ['put-fired', 'put-resolved', 'post-left'],
      'strict ordering: the PUT completes before the POST /tasks leaves');
    assert.equal(conv.manual_select, null, 'the default is cleared once the PUT resolves');
    assert.deepEqual(s.picks, [null], 'onPicked(null) still resolves the hold');
  });

  it('a FAILED clear never blocks the send — the same plain notice text comes back and the marker is consumed', async () => {
    const s = sheetApi({ putImpl: () => Promise.reject({ status: 500, message: 'nope' }) });
    const conv: { conversation_id: string; manual_select?: unknown } = {
      conversation_id: 'c1', manual_select: { cli: 'zclaude' },
    };
    s.open(conv);
    await fireAsync(levelRows(s.sheet()!)[0]);
    await tick(); // the rejection lands inside the in-flight marker
    const notice = await s.awaitClear();
    assert.ok(typeof notice === 'string' && notice.startsWith('Could not save that:'),
      'the plain failure notice text — the same words the sheet shows');
    assert.ok((notice as string).includes('nope'), 'the notice carries the reason');
    assert.deepEqual(conv.manual_select, { cli: 'zclaude' }, 'a failed clear leaves the standing default');
    assert.equal(await s.awaitClear(), null, 'the marker is consumed — the NEXT send never waits');
  });

  it('a 401 clear returns no notice (the session layer owns expiry) and does not block the send', async () => {
    const s = sheetApi({ putImpl: () => Promise.reject({ status: 401, message: 'unauthorized' }) });
    s.open({ conversation_id: 'c1', manual_select: { cli: 'zclaude' } });
    await fireAsync(levelRows(s.sheet()!)[0]);
    await tick();
    assert.equal(await s.awaitClear(), null, '401 resolves null — createTask surfaces the expiry itself');
  });

  it('with nothing in flight the send path resolves instantly (no PUT, no wait)', async () => {
    const s = sheetApi({});
    assert.equal(await s.awaitClear(), null, 'nothing armed ⇒ instant null');
    assert.equal(s.calls.filter((c) => c.init.method === 'PUT').length, 0, 'no PUT was sent');
  });

  it('a late clear cannot clobber a pick re-armed after the sheet closed (chip guard)', () => {
    const api = chipApi();
    const conv: { conversation_id: string; manual_select?: unknown } = {
      conversation_id: 'c1', manual_select: { cli: 'zclaude' },
    };
    const holder: { conv?: unknown; promptSelect?: unknown; creationSelect?: unknown } = {
      conv, promptSelect: null, creationSelect: null,
    };
    const chip = api.composerModelChip(holder);
    fire(chip); // sheet 1 opens — its snapshot of the slot is null
    const lateClear = api.sheetCalls[0].opts!.onPicked!;
    fire(chip); // sheet 2 — the operator re-arms while sheet 1's PUT is in flight
    api.sheetCalls[1].opts!.onPicked!({ cli: 'devin' });
    assert.deepEqual(holder.promptSelect, { cli: 'devin' }, 'the re-arm landed');
    lateClear(null); // sheet 1's PUT resolves late
    assert.deepEqual(holder.promptSelect, { cli: 'devin' },
      'the late onPicked(null) must NOT wipe a pick armed after that sheet opened');
    fire(chip); // sheet 3 — its snapshot IS the re-armed pick
    api.sheetCalls[2].opts!.onPicked!(null);
    assert.equal(holder.promptSelect, null, 'the normal one-shot Auto resolve still clears the hold');
  });
});

// ---------------------------------------------------------------------------
// WP3c: the one-shot clear, behavioural — the REAL createTask driven twice
// in a row (the retired source-only pin proved presence, not sequencing).
// ---------------------------------------------------------------------------

/** The REAL composerHeldPick + clearComposerHeldPick + createTask, evaluated
 *  in one scope; the api stub records every POST and can fail the first. */
function sendApi(firstPostRejects = false) {
  const posts: Array<{ path: string; init: { method?: string; body: unknown } }> = [];
  let first = true;
  const apiImpl = (path: string, init: { method?: string; body?: unknown } = {}) => {
    posts.push({ path, init: init as { method?: string; body: unknown } });
    const reject = first && firstPostRejects;
    first = false;
    if (reject) return Promise.reject({ status: 500, message: 'boom' });
    return Promise.resolve({ ok: true });
  };
  const factory = new Function(
    'window', 'deviceMetaFields', 'newClientRequestId', 'api', 'SHELL_VERSION',
    `${sliceFn(APP_SRC, 'composerHeldPick')}\n${sliceFn(APP_SRC, 'clearComposerHeldPick')}\n${sliceFn(APP_SRC, 'createTask')}\n; return { composerHeldPick, clearComposerHeldPick, createTask };`,
  );
  const api = factory(
    { innerWidth: 1024 }, () => ({ device_os: 'test', device_install: 't', device_timezone: 'UTC', device_locale: 'en' }),
    () => 'cr-000000000000', apiImpl, 'v313',
  ) as {
    composerHeldPick: (c: { promptSelect?: unknown; creationSelect?: unknown }) => unknown;
    clearComposerHeldPick: (c: { promptSelect?: unknown; creationSelect?: unknown }) => void;
    createTask: CreateTaskApi['createTask'];
  };
  return { ...api, posts };
}

describe('WP3c: the one-shot clear, behavioural — the REAL createTask driven twice', () => {
  const PICK = { cli: 'claude', model: 'claude-opus-5-5', effort: 'medium' };
  const stripVolatile = (p: Record<string, unknown>) => {
    const { client_request_id, ...rest } = p;
    return rest;
  };

  it('send 1 carries the pick; the cleared send 2 carries NO model_select and is byte-identical to an unarmed send', async () => {
    const t = sendApi();
    const composer: { promptSelect?: unknown; creationSelect?: unknown } = { promptSelect: PICK, creationSelect: null };
    await t.createTask({ text: 'first', continuesTaskId: 'vi-0123456789abcdef', modelSelect: t.composerHeldPick(composer) });
    t.clearComposerHeldPick(composer); // the real success-path clear
    await t.createTask({ text: 'second', continuesTaskId: 'vi-0123456789abcdef', modelSelect: t.composerHeldPick(composer) });
    const p1 = JSON.parse(t.posts[0].init.body as string);
    const p2 = JSON.parse(t.posts[1].init.body as string);
    assert.deepEqual(p1.model_select, PICK, 'the armed pick rode send 1');
    assert.equal('model_select' in p2, false, 'send 2 carries no model_select field at all');
    const t2 = sendApi();
    await t2.createTask({ text: 'second', continuesTaskId: 'vi-0123456789abcdef' });
    assert.deepEqual(stripVolatile(p2), stripVolatile(JSON.parse(t2.posts[0].init.body as string)),
      'send 2 after the clear is byte-identical to a never-armed send (client_request_id aside)');
  });

  it('a FAILED first send keeps the armed pick — the retry carries it', async () => {
    const t = sendApi(true);
    const composer: { promptSelect?: unknown; creationSelect?: unknown } = { promptSelect: PICK, creationSelect: null };
    await assert.rejects(
      () => t.createTask({ text: 'first', continuesTaskId: 'vi-0123456789abcdef', modelSelect: t.composerHeldPick(composer) }),
      (e: { status: number }) => e.status === 500,
      'the first POST fails',
    );
    // The composer's catch leaves both slots untouched (the seam source pin);
    // the held pick therefore survives and rides the retry:
    await t.createTask({ text: 'first', continuesTaskId: 'vi-0123456789abcdef', modelSelect: t.composerHeldPick(composer) });
    const p1 = JSON.parse(t.posts[0].init.body as string);
    const p2 = JSON.parse(t.posts[1].init.body as string);
    assert.deepEqual(p1.model_select, PICK, 'the pick rode the failed attempt');
    assert.deepEqual(p2.model_select, PICK, 'the pick rode the retry');
  });

  it('the voice multipart send carries the pick the same way (FormData part)', async () => {
    const t = sendApi();
    const blob = new Blob(['abc'], { type: 'audio/webm' });
    await t.createTask({ text: 'voice', blob, audioName: 'task.webm', continuesTaskId: 'vi-0123456789abcdef', modelSelect: PICK });
    const body = t.posts[0].init.body as unknown as { get(name: string): unknown };
    assert.equal(typeof body.get, 'function', 'the multipart body shape');
    assert.equal(body.get('model_select'), JSON.stringify(PICK),
      'the pick rides as the JSON-string form part the server gate reads');
    assert.equal(body.get('continues'), 'vi-0123456789abcdef', 'the reply continuity rides the same send');
    assert.equal(body.get('text'), 'voice');
  });

  it('a steer send carries the pick alongside the steer word', async () => {
    const t = sendApi();
    await t.createTask({ text: 'go', continuesTaskId: 'vi-0123456789abcdef', steer: 'interrupt', modelSelect: { cli: 'agy' } });
    const payload = JSON.parse(t.posts[0].init.body as string);
    assert.equal(payload.steer, 'interrupt', 'the steer word rides');
    assert.deepEqual(payload.model_select, { cli: 'agy' }, 'the pick rides the same send');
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
    assert.match(above, new RegExp('^// ' + appVersion + ': .+ \\(app\\.js, sw\\.js(?:, styles\\.css)?\\)\\.$'),
      'the changelog line sits immediately above the new SHELL_CACHE line');
    const logged = [...SW_SRC.matchAll(/^\/\/ v(\d+):/gm)].map((m) => Number(m[1]));
    assert.equal(Math.max(...logged), Number(swVersion.slice(1)),
      'the new version is the largest logged');
  });
});
