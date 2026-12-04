/**
 * Model/effort split tests (WP-B, 2026-11-08): the pure splitter in app.js
 * executed against a stubbed DOM (answer-provenance.test.ts idiom).
 * Validates the contract table from the spec.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function sliceFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `${name} not found in public/app.js`);
  const rest = src.slice(start);
  const m = /\nfunction \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  children: FakeEl[];
  appended: FakeEl[];
  attrsMap: Map<string, string>;
  handlers: Record<string, ((e?: unknown) => void)[]>;
  listeners: Record<string, ((e?: unknown) => void)[]>;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  addEventListener: (k: string, fn: (e?: unknown) => void) => void;
  append: (...kids: unknown[]) => void;
  appendChild: (kid: unknown) => FakeEl;
  replaceChildren: (...kids: unknown[]) => void;
  click: () => void;
  value: string;
  hidden: boolean;
  querySelector: (s: string) => FakeEl | null;
}

function makeH() {
  const el = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl => {
    const node: FakeEl = {
      tag,
      attrs: attrs ?? {},
      children: children.flat(Infinity) as FakeEl[],
      appended: [],
      attrsMap: new Map(),
      handlers: {},
      listeners: {},
      setAttribute(k: string, v: string) { node.attrsMap.set(k, String(v)); },
      getAttribute(k: string) { return node.attrsMap.has(k) ? String(node.attrsMap.get(k)) : null; },
      addEventListener(k: string, fn: (e?: unknown) => void) { (node.handlers[k] ??= []).push(fn); },
      append(...kids: unknown[]) { node.appended.push(...kids.flat(Infinity) as FakeEl[]); },
      appendChild(kid: unknown) { node.appended.push(kid as FakeEl); return kid as FakeEl; },
      replaceChildren(...kids: unknown[]) { node.children.length = 0; node.appended.length = 0; node.appended.push(...kids.flat(Infinity) as FakeEl[]); },
      click() { for (const fn of node.listeners['click'] ?? []) fn(); },
      value: '', hidden: false, querySelector: () => null,
    };
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as (e?: unknown) => void);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    return node;
  };
  return el;
}

function modelEffortSplitApi() {
  const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
  const slice = sliceFn(src, 'splitModelEffort');
  // Also extract the constant declarations that splitModelEffort depends on
  const consts = src.slice(
    src.indexOf('const SUFFIX_EFFORT_CLIS = new Set'),
    src.indexOf('function splitModelEffort')
  );
  const factory = new Function(`${consts}\n${slice}\n; return { splitModelEffort };`);
  return factory() as { splitModelEffort: (cli: string, model: string, effort: string) => { model: string; effort: string; variant: string } };
}

describe('splitModelEffort contract table (WP-B)', () => {
  const api = modelEffortSplitApi();

  const cases: Array<[string, string, string, string, string, string]> = [
    ['agy', 'gemini-3.8-flash-high', '', 'gemini-3.8-flash', 'high', ''],
    ['agy', 'gpt-oss-120b-medium', '', 'gpt-oss-120b', 'medium', ''],
    ['agy', 'claude-opus-4-6-thinking', '', 'claude-opus-4-6-thinking', '', ''],
    ['agy', 'claude-sonnet-4-6', '', 'claude-sonnet-4-6', '', ''],
    ['devin', 'swe-2-high', '', 'swe-2', 'high', ''],
    ['devin', 'swe-2-high-lightning', '', 'swe-2', 'high', 'lightning'],
    ['devin', 'swe-2', '', 'swe-2', '', ''],
    ['devin', 'glm-5-2-max-1m', '', 'glm-5-2', 'max', '1m'],
    ['claude', 'claude-opus-5-5', 'high', 'claude-opus-5-5', 'high', ''],
    ['zclaude', 'glm-5.3[1m]', '', 'glm-5.3[1m]', '', ''],
    ['codex', 'gpt-5-6-terra-high', '', 'gpt-5-6-terra', 'high', ''],
    ['agy', 'gemini-3.8-flash-high', 'low', 'gemini-3.8-flash', 'low', ''],
  ];

  for (const [cli, model, effort, expModel, expEffort, expVariant] of cases) {
    it(`cli=${cli} model=${model} effort=${effort || '(empty)'} ⇒ model=${expModel} effort=${expEffort || '(empty)'} variant=${expVariant || '(empty)'}`, () => {
      const result = api.splitModelEffort(cli, model, effort);
      assert.equal(result.model, expModel, `model: expected ${expModel}, got ${result.model}`);
      assert.equal(result.effort, expEffort, `effort: expected ${expEffort}, got ${result.effort}`);
      assert.equal(result.variant, expVariant, `variant: expected ${expVariant}, got ${result.variant}`);
    });
  }
});

describe('workProvenanceText integration (WP-B)', () => {
  function batchedProvenanceApi() {
    const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    const statesDecl = /^const TERMINAL_STATES = \[[^\]]*\];$/m.exec(src)?.[0];
    assert.ok(statesDecl, 'TERMINAL_STATES declaration not found in public/app.js');
    // Extract workerModelShown without the constants that follow it
    const wmStart = src.indexOf('function workerModelShown(');
    const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
    const workerModelSlice = src.slice(wmStart, wmEnd);
    // Extract from the constants through splitModelEffort
    const splitStart = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
    const splitEnd = src.indexOf('\nfunction ', src.indexOf('function splitModelEffort(') + 1);
    const splitSlice = src.slice(splitStart, splitEnd);
    const slices = [
      sliceFn(src, 'isTerminal'),
      sliceFn(src, 'plainWorkerLabel'),
      workerModelSlice,
      splitSlice,
      sliceFn(src, 'workProvenanceText'),
      sliceFn(src, 'conversationProvenanceGroups'),
      sliceFn(src, 'conversationProvenanceBlock'),
      sliceFn(src, 'workEventPayload'),
      sliceFn(src, 'workEventWorker'),
      sliceFn(src, 'workEventSwitch'),
      sliceFn(src, 'workEventSubWorker'),
      sliceFn(src, 'taskWorkerHops'),
      sliceFn(src, 'modelDisplay'),
      sliceFn(src, 'prettifyModelName'),
    ];
    const factory = new Function(
      'h', 'strokeIcon',
      `${statesDecl}\n${slices.join('\n')}\n; return { workProvenanceText, conversationProvenanceGroups, conversationProvenanceBlock };`
    );
    const strokeIconStub = () => ({ tag: 'svg', icon: true });
    return factory(makeH(), strokeIconStub) as {
      workProvenanceText: (t: unknown) => string | null;
      conversationProvenanceGroups: (tasks: unknown) => { desc: string; count: number; working: boolean }[];
      conversationProvenanceBlock: (conv: unknown) => unknown | null;
    };
  }

  const api = batchedProvenanceApi();

  it('devin swe-2-high ⇒ exactly "Devin · SWE-2 · high effort"', () => {
    assert.equal(
      api.workProvenanceText({ worker_cli: 'devin', worker_model: 'swe-2-high', worker_effort: '' }),
      'Devin · SWE-2 · high effort');
  });
});

// ---------------------------------------------------------------------------
// WP-2 (2026-11-09, operator feedback vi-d2936a732674): the helper, model and
// effort are SEPARATE labelled parts — never one run-together combination.
// Every example from the brief is an exact assertion.
// ---------------------------------------------------------------------------

describe('workProvenanceText labelled parts (WP-2, 2026-11-09)', () => {
  function workProvenanceApi(): (t: unknown) => string | null {
    const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    const wmStart = src.indexOf('function workerModelShown(');
    const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
    const splitStart = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
    const splitEnd = src.indexOf('\nfunction ', src.indexOf('function splitModelEffort(') + 1);
    const factory = new Function(
      `${sliceFn(src, 'plainWorkerLabel')}\n${src.slice(wmStart, wmEnd)}\n`
        + `${src.slice(splitStart, splitEnd)}\n${sliceFn(src, 'modelDisplay')}\n${sliceFn(src, 'prettifyModelName')}\n${sliceFn(src, 'workProvenanceText')}\n`
        + '; return { workProvenanceText };'
    );
    return (factory() as { workProvenanceText: (t: unknown) => string | null }).workProvenanceText;
  }

  const workProvenanceText = workProvenanceApi();

  it('the brief\'s five examples, exactly', () => {
    assert.equal(
      workProvenanceText({ worker_cli: 'devin', worker_model: 'swe-2-high' }),
      'Devin · SWE-2 · high effort');
    assert.equal(
      workProvenanceText({ worker_cli: 'zclaude', worker_model: 'glm-5.3-flash', worker_effort: 'medium' }),
      'Z-Claude · GLM 5.3 Flash · medium effort');
    assert.equal(
      workProvenanceText({ worker_cli: 'claude', worker_model: 'claude-opus-5-5', worker_effort: 'medium' }),
      'Claude · Opus 5.5 · medium effort');
    assert.equal(
      workProvenanceText({ worker_cli: 'devin', worker_model: 'swe-2-high-lightning' }),
      'Devin · SWE-2 (lightning) · high effort');
    assert.equal(
      workProvenanceText({ worker_cli: 'opencode', worker_model: 'opencode/mimo-v2.6-flash-free' }),
      'OpenCode · Xiaomi · MiMo V2.6 Flash');
  });

  it('an effort-only or model-only record keeps only the parts that were recorded', () => {
    assert.equal(workProvenanceText({ worker_cli: 'agy', worker_effort: 'low' }), 'Antigravity · low effort');
    assert.equal(workProvenanceText({ worker_cli: 'kilo', worker_model: 'kilo/m1:free' }),
      'Kilo · M1');
    assert.equal(workProvenanceText({}), null);
  });
});

describe('answerProvenanceRow integration (WP-B)', () => {
  function provenanceApi2() {
    const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    const provSlice = sliceFn(src, 'answerProvenanceRow');
    // Extract workerModelShown without the constants that follow it
    const wmStart = src.indexOf('function workerModelShown(');
    const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
    const workerModelSlice = src.slice(wmStart, wmEnd);
    // Extract from the constants through splitModelEffort
    const splitStart = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
    const splitEnd = src.indexOf('\nfunction ', src.indexOf('function splitModelEffort(') + 1);
    const splitSlice = src.slice(splitStart, splitEnd);
    const plainWorkerSlice = sliceFn(src, 'plainWorkerLabel');
    const modelDisplaySlice = sliceFn(src, 'modelDisplay');
    const prettifySlice = sliceFn(src, 'prettifyModelName');
    const factory = new Function(
      'h', 'strokeIcon', 'navigate',
      `${plainWorkerSlice}\n${workerModelSlice}\n${splitSlice}\n${modelDisplaySlice}\n${prettifySlice}\n${provSlice}\n; return { answerProvenanceRow };`
    );
    const strokeIconStub = () => ({ tag: 'svg', icon: true });
    const navigate = () => { };
    return factory(makeH(), strokeIconStub, navigate) as {
      answerProvenanceRow: (t: unknown) => FakeEl | null;
    };
  }

  function rowText(node: FakeEl): string {
    let out = '';
    const walk = (n: FakeEl) => {
      for (const c of n.children) {
        if (c && (c as FakeEl).tag !== undefined && Array.isArray((c as FakeEl).children)) walk(c as FakeEl);
        else out += String(c);
      }
    };
    walk(node);
    return out;
  }

  function detailsOf(row: FakeEl): FakeEl {
    return row.children[1] as FakeEl;
  }

  const api = provenanceApi2();

  /** The detail rows in RENDER order, as [label, value] pairs. */
  function detailRows(row: FakeEl): Array<[string, string]> {
    return detailsOf(row).children.map((p) => {
      const span = p.children[0] as FakeEl;
      const strong = p.children[1] as FakeEl;
      return [String(span.children[0]).replace(/: $/, ''), String(strong.children[0])] as [string, string];
    });
  }

  it('zclaude rows read Helper → Model → Effort, and there is no "Ran on" row (WP-2, 2026-11-09)', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-zc', worker_cli: 'zclaude', worker_model: 'glm-5.3-flash', worker_effort: 'medium',
    }) as FakeEl;
    const rows = detailRows(row);
    assert.deepEqual(rows.slice(0, 3), [
      ['Helper', 'Z-Claude'],
      ['Model', 'GLM 5.3 Flash'],
      ['Effort', 'medium'],
    ]);
    assert.equal(rows.some(([label]) => label === 'Ran on'), false, `no Ran on row — got: ${JSON.stringify(rows)}`);
    // The raw cli token never reaches the card.
    assert.equal(rowText(detailsOf(row)).includes('zclaude'), false, 'the raw cli token must not render');
  });

  it('agy gemini-3.8-flash-low has an Effort row "low" and Model row "Gemini 3.8 Flash"', () => {
    const row = api.answerProvenanceRow({
      task_id: 'tk-1', worker_model: 'gemini-3.8-flash-low', worker_cli: 'agy', worker_effort: '',
    }) as FakeEl;
    const text = rowText(detailsOf(row));
    assert.ok(text.includes('Model:'), 'Model row present');
    assert.ok(text.includes('Gemini 3.8 Flash'), `Model row shows split model — got: ${text}`);
    assert.ok(!text.includes('gemini-3.8-flash-low'), 'original model with suffix not shown');
    assert.ok(text.includes('Effort:'), 'Effort row present');
    assert.ok(text.includes('low'), `Effort row shows "low" — got: ${text}`);
  });
});