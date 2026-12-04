/**
 * Model display name tests (WP-4, 2026-11-09): the modelDisplay function in
 * app.js executed against a stubbed DOM (model-effort-split.test.ts idiom).
 * Validates the exact expected strings from the spec contract table.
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

function modelDisplayApi() {
  const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
  // Extract workerModelShown without the constants that follow it
  const wmStart = src.indexOf('function workerModelShown(');
  const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const workerModelSlice = src.slice(wmStart, wmEnd);
  const slices = [
    sliceFn(src, 'plainWorkerLabel'),
    workerModelSlice,
    sliceFn(src, 'modelDisplay'),
    sliceFn(src, 'prettifyModelName'),
  ];
  const factory = new Function(
    'h', 'strokeIcon',
    `${slices.join('\n')}\n; return { modelDisplay };`
  );
  const strokeIconStub = () => ({ tag: 'svg', icon: true });
  return factory(makeH(), strokeIconStub) as {
    modelDisplay: (cli: string, modelId: string) => { maker: string; name: string; variant: string };
  };
}

function workProvenanceApi() {
  const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
  const statesDecl = /^const TERMINAL_STATES = \[[^\]]*\];$/m.exec(src)?.[0];
  assert.ok(statesDecl, 'TERMINAL_STATES declaration not found in public/app.js');
  const wmStart = src.indexOf('function workerModelShown(');
  const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const workerModelSlice = src.slice(wmStart, wmEnd);
  const splitStart = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const splitEnd = src.indexOf('\nfunction ', src.indexOf('function splitModelEffort(') + 1);
  const splitSlice = src.slice(splitStart, splitEnd);
  const slices = [
    statesDecl,
    sliceFn(src, 'isTerminal'),
    sliceFn(src, 'plainWorkerLabel'),
    workerModelSlice,
    splitSlice,
    sliceFn(src, 'modelDisplay'),
    sliceFn(src, 'prettifyModelName'),
    sliceFn(src, 'workProvenanceText'),
    sliceFn(src, 'conversationProvenanceGroups'),
    sliceFn(src, 'conversationProvenanceBlock'),
    sliceFn(src, 'workEventPayload'),
    sliceFn(src, 'workEventWorker'),
    sliceFn(src, 'workEventSwitch'),
    sliceFn(src, 'workEventSubWorker'),
    sliceFn(src, 'taskWorkerHops'),
  ];
  const factory = new Function(
    'h', 'strokeIcon',
    `${slices.join('\n')}\n; return { workProvenanceText, conversationProvenanceGroups, conversationProvenanceBlock };`
  );
  const strokeIconStub = () => ({ tag: 'svg', icon: true });
  return factory(makeH(), strokeIconStub) as {
    workProvenanceText: (t: unknown) => string | null;
    conversationProvenanceGroups: (tasks: unknown) => { desc: string; count: number; working: boolean }[];
    conversationProvenanceBlock: (conv: unknown) => unknown | null;
  };
}

function answerProvenanceApi() {
  const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
  const provSlice = sliceFn(src, 'answerProvenanceRow');
  const wmStart = src.indexOf('function workerModelShown(');
  const wmEnd = src.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
  const workerModelSlice = src.slice(wmStart, wmEnd);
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

/** The detail rows in RENDER order, as [label, value] pairs. */
function detailRows(row: FakeEl): Array<[string, string]> {
  return detailsOf(row).children.map((p) => {
    const span = p.children[0] as FakeEl;
    const strong = p.children[1] as FakeEl;
    return [String(span.children[0]).replace(/: $/, ''), String(strong.children[0])] as [string, string];
  });
}

describe('modelDisplay contract table (WP-4)', () => {
  const api = modelDisplayApi();

  // modelDisplay receives the model AFTER splitModelEffort removed the effort suffix.
  // For kilo/opencode models, this still includes the cli/ prefix (workerModelShown strips it).
  // These are the model IDs that splitModelEffort returns as .model.
  // Note: variant from effort suffixes (lightning, etc.) comes from splitModelEffort, not modelDisplay.
  // modelDisplay only produces variant from [1m] suffix.
  const cases: Array<[string, string, { maker: string; name: string; variant: string }]> = [
    ['claude', 'claude-opus-5-5', { maker: '', name: 'Opus 5.5', variant: '' }],
    ['claude', 'sonnet', { maker: '', name: 'Sonnet', variant: '' }],
    ['claude', 'claude-fable-5-1', { maker: '', name: 'Fable 5.1', variant: '' }],
    ['zclaude', 'glm-5.3-flash[1m]', { maker: '', name: 'GLM 5.3 Flash', variant: '1M context' }],
    ['zclaude', 'glm-5.3', { maker: '', name: 'GLM 5.3', variant: '' }],
    ['agy', 'gemini-3.8-flash', { maker: '', name: 'Gemini 3.8 Flash', variant: '' }],
    ['agy', 'claude-opus-4-6-thinking', { maker: 'Claude', name: 'Opus 4.6', variant: 'thinking' }],
    ['agy', 'gpt-oss-120b', { maker: 'OpenAI', name: 'GPT-OSS 120B', variant: '' }],
    ['devin', 'swe-2', { maker: '', name: 'SWE-2', variant: '' }], // variant 'lightning' from splitModelEffort
    ['devin', 'fable', { maker: 'Claude', name: 'Fable', variant: '' }],
    ['devin', 'claude-fable-5-1', { maker: 'Claude', name: 'Fable 5.1', variant: '' }],
    ['devin', 'cli default', { maker: '', name: '', variant: '' }],
    ['codex', 'gpt-5.6-terra', { maker: '', name: 'GPT-5.6 Terra', variant: '' }],
    ['opencode', 'opencode/mimo-v2.6-flash-free', { maker: 'Xiaomi', name: 'MiMo V2.6 Flash', variant: '' }],
    ['opencode', 'opencode/deepseek-v4.1-flash-free', { maker: '', name: 'DeepSeek V4.1 Flash', variant: '' }],
    ['opencode', 'opencode/beam-free', { maker: '', name: 'Beam', variant: '' }],
    ['kilo', 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free', { maker: 'NVIDIA', name: 'Nemotron 3 Ultra 550B', variant: '' }],
    ['kilo', 'kilo/cohere/north-mini-code:free', { maker: 'Cohere', name: 'North Mini Code', variant: '' }],
    ['kilo', 'kilo/acme/foo-bar-2', { maker: '', name: 'Foo Bar 2', variant: '' }],
  ];

  for (const [cli, modelId, expected] of cases) {
    it(`cli=${cli} modelId=${modelId} ⇒ maker="${expected.maker}" name="${expected.name}" variant="${expected.variant}"`, () => {
      const result = api.modelDisplay(cli, modelId);
      assert.equal(result.maker, expected.maker, `maker: expected "${expected.maker}", got "${result.maker}"`);
      assert.equal(result.name, expected.name, `name: expected "${expected.name}", got "${result.name}"`);
      assert.equal(result.variant, expected.variant, `variant: expected "${expected.variant}", got "${result.variant}"`);
    });
  }
});

describe('workProvenanceText exact expected strings (WP-4)', () => {
  const api = workProvenanceApi();

const cases: Array<[string, string, string, string]> = [
    ['claude', 'claude-opus-5-5', 'high', 'Claude · Opus 5.5 · high effort'],
    ['claude', 'sonnet', '', 'Claude · Sonnet'],
    ['claude', 'claude-fable-5-1', '', 'Claude · Fable 5.1'],
    ['zclaude', 'glm-5.3-flash[1m]', 'medium', 'Z-Claude · GLM 5.3 Flash (1M context) · medium effort'],
    ['zclaude', 'glm-5.3', '', 'Z-Claude · GLM 5.3'],
    ['agy', 'gemini-3.8-flash-high', '', 'Antigravity · Gemini 3.8 Flash · high effort'],
    ['agy', 'claude-opus-4-6-thinking', '', 'Antigravity · Claude · Opus 4.6 (thinking)'],
    ['agy', 'gpt-oss-120b-medium', '', 'Antigravity · OpenAI · GPT-OSS 120B · medium effort'],
    ['devin', 'swe-2-high-lightning', '', 'Devin · SWE-2 (lightning) · high effort'],
    ['devin', 'fable', 'max', 'Devin · Claude · Fable · max effort'],
    ['devin', 'claude-fable-5-1-max', '', 'Devin · Claude · Fable 5.1 · max effort'],
    ['devin', 'cli default', '', 'Devin'],
    ['codex', 'gpt-5.6-terra', 'low', 'Codex · GPT-5.6 Terra · low effort'],
    ['opencode', 'opencode/mimo-v2.6-flash-free', '', 'OpenCode · Xiaomi · MiMo V2.6 Flash'],
    ['opencode', 'opencode/deepseek-v4.1-flash-free', '', 'OpenCode · DeepSeek V4.1 Flash'],
    ['opencode', 'opencode/beam-free', '', 'OpenCode · Beam'],
    ['kilo', 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free', '', 'Kilo · NVIDIA · Nemotron 3 Ultra 550B'],
    ['kilo', 'kilo/cohere/north-mini-code:free', '', 'Kilo · Cohere · North Mini Code'],
    ['kilo', 'kilo/acme/foo-bar-2', '', 'Kilo · Foo Bar 2'],
  ];

  for (const [worker_cli, worker_model, worker_effort, expected] of cases) {
    it(`worker_cli=${worker_cli} worker_model=${worker_model} worker_effort=${worker_effort || '(empty)'} ⇒ "${expected}"`, () => {
      const result = api.workProvenanceText({ worker_cli, worker_model, worker_effort });
      assert.equal(result, expected);
    });
  }
});

describe('answerProvenanceRow Model row exact values (WP-4)', () => {
  const api = answerProvenanceApi();

  const cases: Array<[string, string, string, string]> = [
    ['claude', 'claude-opus-5-5', 'high', 'Opus 5.5'],
    ['claude', 'sonnet', '', 'Sonnet'],
    ['claude', 'claude-fable-5-1', '', 'Fable 5.1'],
    ['zclaude', 'glm-5.3-flash[1m]', 'medium', 'GLM 5.3 Flash (1M context)'],
    ['zclaude', 'glm-5.3', '', 'GLM 5.3'],
    ['agy', 'gemini-3.8-flash-high', '', 'Gemini 3.8 Flash'],
    ['agy', 'claude-opus-4-6-thinking', '', 'Claude · Opus 4.6 (thinking)'],
    ['agy', 'gpt-oss-120b-medium', '', 'OpenAI · GPT-OSS 120B'],
    ['devin', 'swe-2-high-lightning', '', 'SWE-2 (lightning)'],
    ['devin', 'fable', 'max', 'Claude · Fable'],
    ['devin', 'claude-fable-5-1-max', '', 'Claude · Fable 5.1'],
    ['devin', 'cli default', '', ''],
    ['codex', 'gpt-5.6-terra', 'low', 'GPT-5.6 Terra'],
    ['opencode', 'opencode/mimo-v2.6-flash-free', '', 'Xiaomi · MiMo V2.6 Flash'],
    ['opencode', 'opencode/deepseek-v4.1-flash-free', '', 'DeepSeek V4.1 Flash'],
    ['opencode', 'opencode/beam-free', '', 'Beam'],
    ['kilo', 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free', '', 'NVIDIA · Nemotron 3 Ultra 550B'],
    ['kilo', 'kilo/cohere/north-mini-code:free', '', 'Cohere · North Mini Code'],
    ['kilo', 'kilo/acme/foo-bar-2', '', 'Foo Bar 2'],
  ];

  for (const [worker_cli, worker_model, worker_effort, expectedModelVal] of cases) {
    it(`worker_cli=${worker_cli} worker_model=${worker_model} worker_effort=${worker_effort || '(empty)'} ⇒ Model row="${expectedModelVal}"`, () => {
      const row = api.answerProvenanceRow({
        task_id: 'tk-1',
        worker_cli,
        worker_model,
        worker_effort,
      }) as FakeEl;
      if (!expectedModelVal) {
        // No model row should be present when name is empty
        const rows = detailRows(row);
        const modelRow = rows.find(([label]) => label === 'Model');
        assert.ok(!modelRow, `expected no Model row, got: ${JSON.stringify(rows)}`);
      } else {
        const rows = detailRows(row);
        const modelRow = rows.find(([label]) => label === 'Model');
        assert.ok(modelRow, `Model row missing — got: ${JSON.stringify(rows)}`);
        assert.equal(modelRow[1], expectedModelVal);
      }
    });
  }
});

describe('plainWorkerLabel agy/agyc (WP-4)', () => {
  function plainWorkerLabelApi() {
    const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    const factory = new Function(
      `${sliceFn(src, 'plainWorkerLabel')}\n; return { plainWorkerLabel };`
    );
    return (factory() as { plainWorkerLabel: (cli: string) => string }).plainWorkerLabel;
  }
  const plainWorkerLabel = plainWorkerLabelApi();

  it('agy returns Antigravity', () => {
    assert.equal(plainWorkerLabel('agy'), 'Antigravity');
  });
  it('agyc returns Antigravity', () => {
    assert.equal(plainWorkerLabel('agyc'), 'Antigravity');
  });
  it('other clis unchanged', () => {
    assert.equal(plainWorkerLabel('claude'), 'Claude');
    assert.equal(plainWorkerLabel('zclaude'), 'Z-Claude');
    assert.equal(plainWorkerLabel('codex'), 'Codex');
    assert.equal(plainWorkerLabel('devin'), 'Devin');
    assert.equal(plainWorkerLabel('opencode'), 'OpenCode');
    assert.equal(plainWorkerLabel('kilo'), 'Kilo');
  });
});