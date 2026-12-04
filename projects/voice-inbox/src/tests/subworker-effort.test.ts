/**
 * Sub-worker effort tests (WP-2, 2026-11-09): workSubIdentity and workHopLines
 * with effort field from free-stack lane runs.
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

function subworkerApi() {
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
    sliceFn(src, 'workEventPayload'),
    sliceFn(src, 'workEventSubWorker'),
    sliceFn(src, 'workSubIdentity'),
    sliceFn(src, 'workSubHeading'),
    sliceFn(src, 'workHopLines'),
  ];
  const factory = new Function(
    'h', 'strokeIcon',
    `${slices.join('\n')}\n; return { workSubIdentity, workSubHeading, workHopLines };`
  );
  const strokeIconStub = () => ({ tag: 'svg', icon: true });
  return factory(makeH(), strokeIconStub) as {
    workSubIdentity: (sub: unknown) => FakeEl | null;
    workSubHeading: (sub: unknown) => FakeEl | null;
    workHopLines: (task: unknown, hops: unknown, renderLine: (ev: unknown, idx: number) => FakeEl) => FakeEl[];
  };
}

function nodeText(node: FakeEl): string {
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

describe('workSubIdentity with effort (WP-2)', () => {
  const api = subworkerApi();

  it('with effort returns identity line including effort', () => {
    const sub = { cli: 'opencode', model: 'opencode/nemotron-3.5-lightning-free', effort: 'high', run: 'lane-123' };
    const ident = api.workSubIdentity(sub);
    assert.ok(ident !== null, 'workSubIdentity should return element for valid cli');
    const text = nodeText(ident);
    // Expected: "OpenCode · NVIDIA · Nemotron 3.5 Lightning · high effort" (derived via modelDisplay)
    assert.ok(text.includes('OpenCode'), `text should include OpenCode: ${text}`);
    assert.ok(text.includes('NVIDIA'), `text should include NVIDIA: ${text}`);
    assert.ok(text.includes('Nemotron 3.5 Lightning'), `text should include Nemotron 3.5 Lightning: ${text}`);
    assert.ok(text.includes('high effort'), `text should include 'high effort': ${text}`);
  });

  it('without effort returns identity line without effort tail', () => {
    const sub = { cli: 'opencode', model: 'opencode/nemotron-3.5-lightning-free', effort: '', run: 'lane-123' };
    const ident = api.workSubIdentity(sub);
    assert.ok(ident !== null, 'workSubIdentity should return element for valid cli');
    const text = nodeText(ident);
    assert.ok(text.includes('OpenCode'), `text should include OpenCode: ${text}`);
    assert.ok(text.includes('NVIDIA'), `text should include NVIDIA: ${text}`);
    assert.ok(text.includes('Nemotron 3.5 Lightning'), `text should include Nemotron 3.5 Lightning: ${text}`);
    assert.ok(!text.includes('effort'), `text should NOT include 'effort': ${text}`);
  });

  it('with empty cli returns null', () => {
    const sub = { cli: '', model: 'opencode/nemotron-3.5-lightning-free', effort: 'high', run: 'lane-123' };
    const ident = api.workSubIdentity(sub);
    assert.equal(ident, null, 'workSubIdentity should return null for empty cli');
  });

  it('with kilo cli and effort', () => {
    const sub = { cli: 'kilo', model: 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free', effort: 'max', run: 'lane-123' };
    const ident = api.workSubIdentity(sub);
    assert.ok(ident !== null, 'workSubIdentity should return element for kilo');
    const text = nodeText(ident);
    assert.ok(text.includes('Kilo'), `text should include Kilo: ${text}`);
    assert.ok(text.includes('NVIDIA'), `text should include NVIDIA: ${text}`);
    assert.ok(text.includes('Nemotron 3 Ultra 550B'), `text should include Nemotron 3 Ultra 550B: ${text}`);
    assert.ok(text.includes('max effort'), `text should include 'max effort': ${text}`);
  });
});

describe('workHopLines identity key includes effort (WP-2)', () => {
  const api = subworkerApi();

  function renderLine() {
    return { tag: 'div', attrs: {} as Record<string, string>, children: [], appended: [], attrsMap: new Map(), handlers: {}, listeners: {},
      setAttribute() {}, getAttribute() { return null; }, addEventListener() {}, append() {}, appendChild(k: unknown) { return k as FakeEl; },
      replaceChildren() {}, click() {}, value: '', hidden: false, querySelector: () => null };
  }

  it('same run, same cli/model, effort changes high => max creates second identity line', () => {
    const task = {
      events: [
        { kind: 'task.progress', payload: { sub_worker: { run: 'lane-1', cli: 'opencode', model: 'opencode/nemotron-3.5-lightning-free', effort: 'high' }, step: 'step 1' } },
        { kind: 'task.progress', payload: { sub_worker: { run: 'lane-1', cli: 'opencode', model: 'opencode/nemotron-3.5-lightning-free', effort: 'max' }, step: 'step 2' } },
      ]
    };
const hops: unknown[] = []; // no hop headings for this test
    const lines = api.workHopLines(task, hops, renderLine);
    
    // Find identity lines (those with class work-sub-identity)
    const identityLines = lines.filter(l => l.tag === 'div' && l.attrs.class === 'work-sub' && l.children.length > 0 && String((l.children[0] as FakeEl).attrs.class).includes('work-sub-identity'));
    
    // Should have 2 identity lines because effort changed
    assert.equal(identityLines.length, 2, `expected 2 identity lines, got ${identityLines.length}`);
    
    // First should have 'high effort'
    const firstText = nodeText(identityLines[0]);
    assert.ok(firstText.includes('high effort'), `first identity should have 'high effort': ${firstText}`);
    
    // Second should have 'max effort'
    const secondText = nodeText(identityLines[1]);
    assert.ok(secondText.includes('max effort'), `second identity should have 'max effort': ${secondText}`);
  });

  it('same run, same cli/model/effort does NOT create duplicate identity line', () => {
    const task = {
      events: [
        { kind: 'task.progress', payload: { sub_worker: { run: 'lane-1', cli: 'opencode', model: 'opencode/nemotron-3.5-lightning-free', effort: 'high' }, step: 'step 1' } },
        { kind: 'task.progress', payload: { sub_worker: { run: 'lane-1', cli: 'opencode', model: 'opencode/nemotron-3.5-lightning-free', effort: 'high' }, step: 'step 2' } },
      ]
    };
    const hops: unknown[] = [];
    const lines = api.workHopLines(task, hops, renderLine);
    
    const identityLines = lines.filter(l => l.tag === 'div' && l.attrs.class === 'work-sub' && l.children.length > 0 && String((l.children[0] as FakeEl).attrs.class).includes('work-sub-identity'));
    
    // Should have only 1 identity line because effort is the same
    assert.equal(identityLines.length, 1, `expected 1 identity line, got ${identityLines.length}`);
  });

  it('different run creates new Background build heading and identity line', () => {
    const task = {
      events: [
        { kind: 'task.progress', payload: { sub_worker: { run: 'lane-1', cli: 'opencode', model: 'opencode/nemotron-3.5-lightning-free', effort: 'high' }, step: 'step 1' } },
        { kind: 'task.progress', payload: { sub_worker: { run: 'lane-2', cli: 'opencode', model: 'opencode/nemotron-3.5-lightning-free', effort: 'high' }, step: 'step 2' } },
      ]
    };
    const hops: unknown[] = [];
    const lines = api.workHopLines(task, hops, renderLine);
    
    // Find Background build headings
    const buildHeadings = lines.filter(l => l.tag === 'div' && String(l.attrs.class).includes('work-build-heading'));
    assert.equal(buildHeadings.length, 2, `expected 2 Background build headings, got ${buildHeadings.length}`);
    
    // Find identity lines
    const identityLines = lines.filter(l => l.tag === 'div' && l.attrs.class === 'work-sub' && l.children.length > 0 && String((l.children[0] as FakeEl).attrs.class).includes('work-sub-identity'));
    assert.equal(identityLines.length, 2, `expected 2 identity lines, got ${identityLines.length}`);
  });
});