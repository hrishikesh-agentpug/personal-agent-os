/**
 * System status stat rows (telegram residue wean, WP-10): the stats block
 * lists the catch-up loop and no longer a "Bot process" row (the bot was
 * retired; its row read a stale lock file). Renders the real renderSystemBody
 * sliced from public/app.js in the same fake-DOM sandbox system-view.test.ts
 * uses.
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

const STATUS = {
  generated_at: 1760000000,
  threads: { running_count: 1, queued_count: 0, active_topic_count: 2, total_topic_count: 5 },
  workers: { alive_count: 3, slot_used: 1, slot_ceiling: 4 },
  system: { cpu_percent: 12, cpu_count: 8, mem_used: 1e9, mem_total: 1e10, mem_percent: 10, uptime_secs: 3600, disks: {} },
  assistant_mem_bytes: 5e6,
  pa_dir_size: { bytes: 1e6, files: 10 },
  health: { catchup_pid: null, catchup_alive: false },
};

function renderStatsRows(statsOpen: boolean): FakeEl {
  const theBody = makeEl('div', { id: 'system-body' });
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
    'function applySystemFocus() {}',
    'function openFailureSheet() {}',
    sliceFunction('systemAttentionRow'),
    sliceFunction('systemAttentionSection'),
    sliceFunction('systemActivityRow'),
    sliceFunction('systemActivitySection'),
    sliceFunction('systemSettingsSection'),
    sliceFunction('renderSystemBody'),
    'renderSystemBody(STATUS, [], []);',
    'return document.getElementById("system-body");',
  ].join('\n');
  return new Function(
    'h', 'document', 'state', 'navigate', 'STATUS', 'refreshSystemStatus',
    source,
  )(
    makeEl, doc, { systemFocusId: null, systemStatsOpen: statsOpen }, () => {}, STATUS,
    () => { throw new Error('refreshSystemStatus must not run in this test'); },
  ) as FakeEl;
}

describe('System status stat rows', () => {
  it('lists the Catch-up loop row and no Bot process row', () => {
    const body = renderStatsRows(true);
    const labels = findByClass(body, 'stat-row').map((r) => textOf(findByClass(r, 'meta')[0]).trim());
    assert.ok(labels.includes('Catch-up loop'), `stat labels: ${labels.join(', ')}`);
    assert.ok(!labels.includes('Bot process'), 'the retired bot row must not render');
    assert.ok(!textOf(body).includes('Bot process'));
  });
});
