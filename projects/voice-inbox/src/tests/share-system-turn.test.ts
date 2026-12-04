/**
 * WP-L recheck F1 (2026-11-06): the PUBLIC share page must never render a
 * machine prompt. A system (machine-written) turn's said-line shows its
 * user-readable trigger, falling back to the shared SYSTEM_TURN_LABEL — the
 * same rule app.js's turnRequestLabel enforces for the authenticated PWA
 * (trigger-turns.test.ts). public/share.js carries the port; the server
 * substitutes the same value into the share payload's request_text
 * (routes.test.ts share cases), so the raw prompt never leaves the server
 * AND never renders even if a stale payload shape arrives.
 *
 * The share.js asset is read through the SHARE_JS env override so a can-fail
 * proof runs against a mutated COPY, never the served file (the strip-twin
 * pattern). The label literal is pinned EQUAL across app.js and share.js —
 * a one-sided wording change would show the authenticated app and the public
 * page two different sentences for the same turn.
 */

import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const MACHINE_PROMPT = 'Condition-gated resume [cr-1a2b3c4d]: run python C:\\pa\\condition_resume.py check';
const TRIGGER = 'Automatic follow-up - check the booking';

function srcPath(which: 'app' | 'share'): string {
  const env = which === 'app' ? process.env.APP_JS : process.env.SHARE_JS;
  return env
    ? resolve(PKG_ROOT, env)
    : join(PKG_ROOT, 'public', which === 'app' ? 'app.js' : 'share.js');
}

/** Extract [functionName, …next top-level `function`) — the function source.
 *  Asserts the anchor resolved (the strip-twin gotcha: a rename must fail the
 *  individual test, never leave the suite silently empty). */
function sliceFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `${name} not found in source`);
  const rest = src.slice(start);
  const m = /\nfunction \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

function sliceConstLine(src: string, name: string): string {
  const m = new RegExp(`^const ${name} = .+;$`, 'm').exec(src);
  assert.ok(m, `const ${name} not found in source`);
  return m[0];
}

function sliceBlockConst(src: string, name: string): string {
  const m = new RegExp(`^const ${name} = \\{[\\s\\S]*?\\n\\};`, 'm').exec(src);
  assert.ok(m, `const ${name} block not found in source`);
  return m[0];
}

// --- minimal DOM stubs for share.js's h() ----------------------------------
// h() appends `child instanceof Node ? child : document.createTextNode(...)`
// — real DOM elements ARE Nodes, so the stub ELEMENTS must pass the same
// instanceof check or h() stringifies them ("[object Object]"). One base
// class plays Node; both element and text stubs extend it.

class StubNode {
  textContent?: string;
  constructor(t?: string) {
    if (t !== undefined) this.textContent = t;
  }
}

class StubTextNode extends StubNode {}

class StubElement extends StubNode {
  tagName: string;
  attrs: Record<string, string> = {};
  children: unknown[] = [];
  constructor(tag: string) {
    super();
    this.tagName = tag;
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = String(v);
  }
  append(...kids: unknown[]): void {
    this.children.push(...kids);
  }
}

function makeEl(tag: string): StubElement {
  return new StubElement(tag);
}

function textOf(node: unknown): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (node instanceof StubNode) {
    if (Array.isArray((node as StubElement).children)) {
      return (node as StubElement).children.map(textOf).join('');
    }
    return node.textContent ?? '';
  }
  return '';
}

function firstOfClass(node: unknown, cls: string): StubElement | undefined {
  const walk = (v: unknown): StubElement | undefined => {
    if (Array.isArray(v)) {
      for (const item of v) {
        const hit = walk(item);
        if (hit) return hit;
      }
      return undefined;
    }
    if (!(v instanceof StubElement)) return undefined;
    const el = v as StubElement;
    if (el.attrs['class'] && String(el.attrs['class']).split(/\s+/).includes(cls)) return el;
    for (const c of el.children) {
      const hit = walk(c);
      if (hit) return hit;
    }
    return undefined;
  };
  return walk(node);
}

interface ShareModule {
  renderTurn: (task: Record<string, unknown>) => StubElement;
  turnRequestLabel: (task: Record<string, unknown>) => string;
  SYSTEM_TURN_LABEL: string;
}

function loadShare(): ShareModule {
  const src = readFileSync(srcPath('share'), 'utf8');
  const slice = [
    sliceBlockConst(src, 'STATE_LABELS'),
    sliceConstLine(src, 'SYSTEM_TURN_LABEL'),
    sliceFn(src, 'h'),
    sliceFn(src, 'formatTime'),
    sliceFn(src, 'stripProducerLogLines'),
    sliceFn(src, 'turnRequestLabel'),
    sliceFn(src, 'stateLabel'),
    sliceFn(src, 'renderTurn'),
  ].join('\n');
  const document = {
    createElement: (tag: string) => makeEl(tag),
    createTextNode: (t: string) => new StubTextNode(t),
  };
  const factory = new Function(
    'document',
    'Node',
    `${slice}\n; return { renderTurn, turnRequestLabel, SYSTEM_TURN_LABEL };`
  );
  // `Node` binds the BASE class: h()'s `child instanceof Node` must accept
  // both stub elements and stub text nodes, or elements get stringified.
  return factory(document, StubNode) as ShareModule;
}

function baseTask(): Record<string, unknown> {
  return {
    task_id: 'vi-sys00000001',
    state: 'done',
    created_at: '2026-11-06T12:00:00.000Z',
    input_requests: [],
  };
}

describe('share page system turns — never a machine prompt (WP-L recheck F1, 2026-11-06)', () => {
  it('a system turn renders its trigger in the said-line; the machine prompt never renders', () => {
    const share = loadShare();
    const nodes = share.renderTurn({
      ...baseTask(),
      system_turn: true,
      request_text: MACHINE_PROMPT,
      trigger: TRIGGER,
    });
    const said = firstOfClass(nodes, 'turn-said');
    assert.ok(said, 'the said-line renders');
    const text = textOf(said);
    assert.ok(text.includes(TRIGGER), 'the trigger text shows');
    assert.ok(!text.includes('Condition-gated resume'), 'the machine prompt never renders');
    assert.ok(!text.includes('run python'), 'the raw prompt body never renders');
  });

  it('a system turn without a trigger falls back to SYSTEM_TURN_LABEL', () => {
    const share = loadShare();
    const label = share.turnRequestLabel({ system_turn: true, trigger: '   ', request_text: MACHINE_PROMPT });
    assert.equal(label, share.SYSTEM_TURN_LABEL, 'a blank trigger falls back to the shared label');
    assert.equal(
      share.turnRequestLabel({ system_turn: true, request_text: MACHINE_PROMPT }),
      share.SYSTEM_TURN_LABEL
    );
    const nodes = share.renderTurn({ ...baseTask(), system_turn: true, request_text: MACHINE_PROMPT });
    const said = firstOfClass(nodes, 'turn-said');
    assert.ok(said, 'the said-line renders');
    assert.equal(textOf(said), share.SYSTEM_TURN_LABEL);
    assert.ok(!textOf(said).includes('run python'), 'the machine prompt never renders');
  });

  it('operator turns keep rendering their own request text', () => {
    const share = loadShare();
    assert.equal(share.turnRequestLabel({ request_text: 'plan the trip' }), 'plan the trip');
    const nodes = share.renderTurn({ ...baseTask(), request_text: 'plan the trip' });
    const said = firstOfClass(nodes, 'turn-said');
    assert.ok(said, 'the said-line renders');
    assert.equal(textOf(said), 'plan the trip');
  });

  it('the label literal is byte-equal across public/app.js and public/share.js', () => {
    const app = readFileSync(srcPath('app'), 'utf8');
    const share = readFileSync(srcPath('share'), 'utf8');
    const appLabel = /^const SYSTEM_TURN_LABEL = '(.+)';$/m.exec(app)?.[1];
    const shareLabel = /^const SYSTEM_TURN_LABEL = '(.+)';$/m.exec(share)?.[1];
    assert.ok(appLabel, 'app.js lost the SYSTEM_TURN_LABEL literal');
    assert.ok(shareLabel, 'share.js lost the SYSTEM_TURN_LABEL literal');
    assert.equal(shareLabel, appLabel, 'the authenticated app and the public share page show different labels');
    // The share renderer routes through the port, and the port mirrors
    // app.js's rule (trigger -> label fallback; never raw request_text).
    assert.match(share, /function turnRequestLabel\(task\)/, 'share.js lost the turnRequestLabel port');
    assert.match(share, /turnRequestLabel\(task\)/, "share.js renderTurn no longer routes through turnRequestLabel'");
    assert.match(app, /function turnRequestLabel\(task\)/, 'app.js lost the turnRequestLabel helper');
  });
});
