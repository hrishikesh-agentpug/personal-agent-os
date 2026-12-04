/**
 * WP-11: PWA renders status_detail (dispatch-durability 2026-10-22).
 *
 * Slices the REAL functions from public/app.js and drives them — the same
 * slice-execute idiom used by read-state.test.ts and phone-fixes.test.ts.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

type AnyFn = (...args: any[]) => any;

/** A top-level `function <name>(` (or `async function`) through the first column-0 `}`. */
function sliceFunction(name: string): string {
  const plain = APP_SRC.indexOf(`\nfunction ${name}(`);
  const asyncAt = APP_SRC.indexOf(`\nasync function ${name}(`);
  const at = plain !== -1 ? plain : asyncAt;
  assert.notEqual(at, -1, `function ${name} not found in public/app.js`);
  const end = APP_SRC.indexOf('\n}', at + 1);
  assert.notEqual(end, -1, `function ${name} has no closing brace`);
  return APP_SRC.slice(at + 1, end + 2);
}

/** A top-level `const <name> = …;` statement (single- or multi-line). */
function sliceConst(name: string): string {
  const match = new RegExp(`\\n(const ${name} = [\\s\\S]*?;)\\n`).exec(APP_SRC);
  assert.ok(match, `const ${name} not found in public/app.js`);
  return match[1];
}

/** Minimal fake h(): enough of the app's element builder for sliced render functions. */
function fakeH(tag: string, props: Record<string, unknown> = {}, ...children: unknown[]): FakeNode {
  const el: FakeNode = {
    tag,
    props: { ...props },
    children: [],
    textContent: '',
    setAttribute(name: string, v: unknown) { this.props[name] = v; },
  };
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v as string;
    else if (k === 'id') el.id = v as string;
    else (el as unknown as Record<string, unknown>)[k] = v;
  }
  for (const c of children) if (c !== null && c !== undefined) el.children.push(c);
  if (el.children.length && el.children.every((c) => typeof c === 'string')) {
    el.textContent = (el.children as string[]).join('');
  }
  return el;
}

interface FakeNode {
  tag: string;
  props: Record<string, unknown>;
  children: unknown[];
  className?: string;
  id?: string;
  textContent: string;
  setAttribute(name: string, v: unknown): void;
  [key: string]: unknown;
}

describe('WP-11: status_detail rendering (public/app.js)', () => {
  /** Load compactAge, statusDetailText, turnSummaryText, and newestFailureReason from the real source. */
  function loadStatusDetailFns() {
    const slices = [
      sliceFunction('compactAge'),
      sliceFunction('statusDetailText'),
      sliceFunction('newestFailureReason'),
      sliceFunction('turnSummaryText'),
    ].join('\n');
    const scope = new Function(slices + '\n; return { compactAge, statusDetailText, newestFailureReason, turnSummaryText };')() as {
      compactAge: AnyFn;
      statusDetailText: AnyFn;
      newestFailureReason: AnyFn;
      turnSummaryText: AnyFn;
    };
    return scope;
  }

  it('RD1: statusDetailText returns detail text with compactAge suffix', () => {
    const { compactAge, statusDetailText } = loadStatusDetailFns();
    const threeMinAgo = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    const detail = { text: 'Waiting to start: the computer is short on memory', since: threeMinAgo };
    const out = statusDetailText(detail);
    const age = compactAge(threeMinAgo);
    assert.ok(out.includes('Waiting to start: the computer is short on memory'));
    assert.ok(out.includes(age));
    assert.ok(out.includes('\u00b7'));
  });

  it('RD2: statusDetailText returns empty string for null/garbage input, but returns text when text is valid', () => {
    const { statusDetailText, compactAge } = loadStatusDetailFns();
    assert.equal(statusDetailText(null), '');
    assert.equal(statusDetailText(undefined), '');
    assert.equal(statusDetailText({}), '');
    assert.equal(statusDetailText({ text: '' }), '');
    assert.equal(statusDetailText({ text: '   ' }), '');
    assert.equal(statusDetailText({ since: '2026-01-01T00:00:00.000Z' }), '');
    // Valid text with valid since returns text + age
    const now = new Date().toISOString();
    assert.equal(statusDetailText({ text: 'ok', since: now }), 'ok · ' + compactAge(now));
  });

  it('RD3: turnSummaryText of a routed task with status_detail returns the detail text with age, never Routed/Sent', () => {
    const { turnSummaryText } = loadStatusDetailFns();
    const task = {
      state: 'routed',
      result_short: null,
      result_summary: null,
      input_requests: [],
      events: [],
      status_detail: { text: 'Handed off — waiting to start', since: new Date().toISOString() },
    };
    const out = turnSummaryText(task);
    assert.ok(out.startsWith('Handed off — waiting to start'));
    assert.ok(out.includes(' · '));
    assert.ok(!out.includes('Routed'));
    assert.ok(!out.includes('Sent'));
  });

  it('RD4: turnSummaryText without status_detail is unchanged (pin)', () => {
    const { turnSummaryText } = loadStatusDetailFns();
    const task = {
      state: 'running',
      result_short: null,
      result_summary: null,
      input_requests: [],
      events: [],
    };
    const out = turnSummaryText(task);
    assert.equal(out, 'Working on this…');
  });

  it('turnSummaryText awaiting_input still returns prompt (status_detail not consulted)', () => {
    const { turnSummaryText } = loadStatusDetailFns();
    const task = {
      state: 'awaiting_input',
      input_requests: [{ status: 'pending', prompt: 'Please confirm' }],
      status_detail: { text: 'Should not appear', since: new Date().toISOString() },
    };
    const out = turnSummaryText(task);
    assert.equal(out, 'Please confirm');
  });

  it('turnSummaryText failed state returns failure reason (status_detail not consulted)', () => {
    const { turnSummaryText } = loadStatusDetailFns();
    const task = {
      state: 'failed',
      events: [{ kind: 'task.failed', payload: { reason: 'timeout' } }],
      status_detail: { text: 'Should not appear', since: new Date().toISOString() },
    };
    const out = turnSummaryText(task);
    assert.ok(out.includes('timeout'));
  });
});