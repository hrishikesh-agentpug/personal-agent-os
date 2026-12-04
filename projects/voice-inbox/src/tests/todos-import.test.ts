/**
 * WP-1 (2026-11-13) - the to-do transfer import page.
 *
 * REAL functions sliced from public/todos-import.js and executed in a
 * `new Function` sandbox (the steer-queue-ui.test.ts idiom: execute the REAL
 * source, never a hand copy), plus source-level pins for the wiring that
 * cannot be reached by slicing (CSP meta, script reference, no network
 * origins, no DOM-injection sink).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const IMPORT_JS_SRC = readFileSync(join(PKG_ROOT, 'public', 'todos-import.js'), 'utf8');
const IMPORT_HTML_SRC = readFileSync(join(PKG_ROOT, 'public', 'todos-import.html'), 'utf8');

/** Slice one `function NAME(` declaration out of the real source: from its
 *  start to the start of the next top-level `function ` line (or EOF). */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `function ${name}() not found in public/todos-import.js`);
  const rest = s.slice(idx);
  const m = /\n\s*function \w+\(/.exec(rest.slice(1));
  return m ? rest.slice(0, 1 + m.index) : rest;
}

/** The IIFE-level constants the slices read (harness rule 2: every free
 *  identifier the slices touch is passed into the sandbox). Parsed from the
 *  real source so a shipped value change always propagates. */
const CONSTS_SRC = (IMPORT_JS_SRC.match(/^\s*var (?:PAYLOAD_MAX|TODO_MAX|STORE_KEY) = [^;\n]+;/gm) ?? []).join('\n');

/** Compile the named slices in a sandbox whose free identifiers are the
 *  given factory params. Only globals (JSON/Date/Math/Set/crypto), the IIFE
 *  consts above, and the slices' own collaborators are ever needed here. */
function sandbox(names: readonly string[], params: readonly string[], values: readonly unknown[]): Record<string, AnyFn> {
  assert.ok(CONSTS_SRC.includes('PAYLOAD_MAX') && CONSTS_SRC.includes('TODO_MAX') && CONSTS_SRC.includes('STORE_KEY'),
    'the IIFE constants must be present in public/todos-import.js');
  const decls = names.map((n) => sliceFn(IMPORT_JS_SRC, n)).join('\n');
  const factory = new Function(...params, `${CONSTS_SRC}\n${decls}\n; return { ${names.join(', ')} };`);
  return factory(...values) as Record<string, AnyFn>;
}

type AnyFn = (...args: never[]) => unknown;

/** A localStorage-like stub over a plain record. */
function makeStorage(store: Record<string, string>) {
  return { getItem: (k: string) => (k in store ? store[k] : null) };
}

const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));

describe('WP-1 - to-do transfer import page (public/todos-import.*)', () => {
  // ------------------------------------------------------- parseTodoPayload
  it('P1: parseTodoPayload decodes a valid encoded JSON array of strings', () => {
    const { parseTodoPayload } = sandbox(['parseTodoPayload'], [], []);
    const f = parseTodoPayload as (h: unknown) => string[];
    assert.deepEqual(f('#' + enc(['buy milk', 'call the bank'])), ['buy milk', 'call the bank']);
    assert.deepEqual(f('#' + enc(['  spaced  '])), ['spaced'], 'entries come back trimmed');
    assert.deepEqual(f(''), []);
    assert.deepEqual(f('#'), []);
    assert.deepEqual(f(null), []);
    assert.deepEqual(f(undefined), []);
    assert.deepEqual(f(42), []);
  });

  it('P2: parseTodoPayload tolerates non-JSON and JSON that is not an array', () => {
    const { parseTodoPayload } = sandbox(['parseTodoPayload'], [], []);
    const f = parseTodoPayload as (h: unknown) => string[];
    assert.deepEqual(f('#not json at all'), []);
    assert.deepEqual(f('#%zz malformed percent'), [], 'malformed percent-encoding must not throw');
    assert.deepEqual(f('#' + encodeURIComponent('{"a":1}')), [], 'a JSON object is not a payload');
    assert.deepEqual(f('#' + encodeURIComponent('42')), [], 'a JSON number is not a payload');
    assert.deepEqual(f('#' + encodeURIComponent('"just a string"')), [], 'a JSON string is not a payload');
    assert.deepEqual(f('#' + encodeURIComponent('null')), []);
  });

  it('P3: parseTodoPayload filters mixed entries and ignores a missing leading #', () => {
    const { parseTodoPayload } = sandbox(['parseTodoPayload'], [], []);
    const f = parseTodoPayload as (h: unknown) => string[];
    const mixed = ['ok one', 5, null, '   ', { x: 1 }, true, 'ok two'];
    assert.deepEqual(f(enc(mixed)), ['ok one', 'ok two'], 'non-strings and whitespace-only entries drop');
    assert.deepEqual(f(enc(['no hash marker'])), ['no hash marker'], 'a missing # is tolerated');
  });

  it('P4: parseTodoPayload caps at 50 entries', () => {
    const { parseTodoPayload } = sandbox(['parseTodoPayload'], [], []);
    const f = parseTodoPayload as (h: unknown) => string[];
    const sixty = Array.from({ length: 60 }, (_, i) => 'item ' + i);
    const out = f(enc(sixty));
    assert.equal(out.length, 50);
    assert.deepEqual(out, sixty.slice(0, 50), 'the FIRST 50 entries are kept');
  });

  // ------------------------------------------------------------ mergeTodos
  it('M1: mergeTodos appends in order with done:false and unique ids', () => {
    const { mergeTodos } = sandbox(['mergeTodos', 'todoUniqueId'], [], []);
    const f = mergeTodos as (e: unknown, i: unknown) => { id: string; text: string; done: boolean; createdAt: number }[];
    const out = f([], ['first', 'second']);
    assert.equal(out.length, 2);
    assert.deepEqual(out.map((t) => t.text), ['first', 'second']);
    for (const t of out) {
      assert.equal(t.done, false);
      assert.equal(typeof t.createdAt, 'number');
      assert.equal(typeof t.id, 'string');
      assert.ok(t.id.length > 0);
    }
    assert.notEqual(out[0].id, out[1].id, 'ids are unique');
  });

  it('M2: mergeTodos skips an exact duplicate already in existing', () => {
    const { mergeTodos } = sandbox(['mergeTodos', 'todoUniqueId'], [], []);
    const f = mergeTodos as (e: unknown, i: unknown) => { text: string }[];
    const existing = [
      { id: 'x1', text: 'buy milk', done: false, createdAt: 1 },
      { id: 'x2', text: 'call bank', done: true, createdAt: 2 },
    ];
    const out = f(existing, ['buy milk', 'post letter']);
    assert.deepEqual(out.map((t) => t.text), ['buy milk', 'call bank', 'post letter']);
    assert.equal(out.length, 3, 'only the genuinely new text is appended');
  });

  it('M3: mergeTodos skips duplicates within incoming itself', () => {
    const { mergeTodos } = sandbox(['mergeTodos', 'todoUniqueId'], [], []);
    const f = mergeTodos as (e: unknown, i: unknown) => { text: string }[];
    const out = f([], ['dupe', 'dupe', 'other', 'dupe']);
    assert.deepEqual(out.map((t) => t.text), ['dupe', 'other']);
  });

  it('M4: mergeTodos never mutates its inputs', () => {
    const { mergeTodos } = sandbox(['mergeTodos', 'todoUniqueId'], [], []);
    const f = mergeTodos as (e: unknown, i: unknown) => unknown[];
    const existing = [{ id: 'x1', text: 'a', done: false, createdAt: 1 }];
    const incoming = ['a', 'b'];
    const existingCopy = JSON.parse(JSON.stringify(existing));
    const incomingCopy = JSON.parse(JSON.stringify(incoming));
    f(existing, incoming);
    assert.deepEqual(existing, existingCopy, 'existing is untouched');
    assert.deepEqual(incoming, incomingCopy, 'incoming is untouched');
  });

  it('M5: mergeTodos caps at 200 keeping the LAST 200 (195 + 10 -> 200, first 5 existing dropped)', () => {
    const { mergeTodos } = sandbox(['mergeTodos', 'todoUniqueId'], [], []);
    const f = mergeTodos as (e: unknown, i: unknown) => { text: string }[];
    const existing = Array.from({ length: 195 }, (_, i) => ({
      id: 'e' + i, text: 't' + i, done: false, createdAt: i,
    }));
    const incoming = Array.from({ length: 10 }, (_, i) => 'new ' + i);
    const out = f(existing, incoming);
    assert.equal(out.length, 200);
    assert.equal(out[0].text, 't5', 'the FIRST 5 of existing are the ones dropped');
    assert.deepEqual(out.slice(190).map((t) => t.text), incoming, 'all 10 incoming ride the tail');
  });

  it('M6: mergeTodos never throws on junk inputs', () => {
    const { mergeTodos } = sandbox(['mergeTodos', 'todoUniqueId'], [], []);
    const f = mergeTodos as (e: unknown, i: unknown) => unknown[];
    assert.deepEqual(f(null, null), []);
    assert.deepEqual(f(undefined, undefined), []);
    assert.deepEqual(f('nope', 'nope'), []);
    const junkBase = f([null, 5], [42, null, 'kept']);
    assert.equal(junkBase.length, 3, 'junk base entries pass through untouched; only the string incoming entry appends');
    assert.deepEqual((junkBase[2] as { text: string }).text, 'kept');
  });

  // -------------------------------------------------------- readStoredTodos
  it('R1: readStoredTodos returns a valid stored array', () => {
    const { readStoredTodos } = sandbox(['readStoredTodos'], [], []);
    const f = readStoredTodos as (s: unknown) => unknown[];
    const valid = [
      { id: 'x1', text: 'a', done: false, createdAt: 1 },
      { id: 'x2', text: 'b', done: true, createdAt: 2 },
    ];
    const out = f(makeStorage({ 'vi.todos': JSON.stringify(valid) }));
    assert.deepEqual(out, valid);
  });

  it('R2: readStoredTodos returns [] for corrupt JSON and a missing key', () => {
    const { readStoredTodos } = sandbox(['readStoredTodos'], [], []);
    const f = readStoredTodos as (s: unknown) => unknown[];
    assert.deepEqual(f(makeStorage({ 'vi.todos': 'not json{{' })), []);
    assert.deepEqual(f(makeStorage({})), [], 'missing key');
    assert.deepEqual(f(makeStorage({ 'vi.todos': '42' })), [], 'a non-array JSON value drops');
    assert.deepEqual(f(makeStorage({ 'vi.todos': '"str"' })), []);
  });

  it('R3: readStoredTodos drops malformed entries and keeps valid ones', () => {
    const { readStoredTodos } = sandbox(['readStoredTodos'], [], []);
    const f = readStoredTodos as (s: unknown) => { text: string }[];
    const stored = [
      { id: 'ok1', text: 'good', done: false, createdAt: 1 },
      { id: 'bad1', done: false, createdAt: 2 },                    // no text
      { id: 'bad2', text: 'x', createdAt: 3 },                      // no done
      { id: 'bad3', text: 5, done: false, createdAt: 4 },           // non-string text
      { id: 'bad4', text: 'y', done: 'no', createdAt: 5 },          // non-boolean done
      null,                                                         // junk entry
      'plain string',                                               // junk entry
      { id: 'ok2', text: 'also good', done: true, createdAt: 6 },
    ];
    const out = f(makeStorage({ 'vi.todos': JSON.stringify(stored) }));
    assert.deepEqual(out.map((t) => t.text), ['good', 'also good']);
  });

  // ------------------------------------------------- source pins (real files)
  it('S1: todos-import.html carries the CSP meta and references todos-import.js', () => {
    assert.match(
      IMPORT_HTML_SRC,
      /<meta http-equiv="Content-Security-Policy" content="default-src 'self'">/,
      'the CSP meta must be present verbatim'
    );
    assert.match(IMPORT_HTML_SRC, /<script src="\.\/todos-import\.js" defer><\/script>/,
      'the page must load todos-import.js deferred');
    assert.match(IMPORT_HTML_SRC, /<title>Add to-dos<\/title>/);
    assert.equal((IMPORT_HTML_SRC.match(/<h1>Add to-dos<\/h1>/g) ?? []).length, 1, 'exactly one h1');
    assert.equal((IMPORT_HTML_SRC.match(/<main id="app"><\/main>/g) ?? []).length, 1, 'exactly one empty #app main');
    assert.doesNotMatch(IMPORT_HTML_SRC, /<style[\s>]/, 'no inline style block');
    assert.doesNotMatch(IMPORT_HTML_SRC, /style="/, 'no inline style attributes');
    assert.equal((IMPORT_HTML_SRC.match(/<script/g) ?? []).length, 1, 'exactly one script tag (no inline script bodies)');
  });

  it('S2: todos-import.js is strict, knows vi.todos, and has no DOM-injection sink', () => {
    assert.ok(IMPORT_JS_SRC.startsWith("'use strict';"), 'the script must be strict');
    assert.ok(IMPORT_JS_SRC.includes("'vi.todos'"), 'the storage key must be named in the source');
    assert.ok(!IMPORT_JS_SRC.includes('innerHTML'), 'textContent building only — the injection sink is forbidden');
    assert.ok(IMPORT_JS_SRC.includes('function parseTodoPayload('));
    assert.ok(IMPORT_JS_SRC.includes('function mergeTodos('));
    assert.ok(IMPORT_JS_SRC.includes('function readStoredTodos('));
    assert.ok(!/fetch\s*\(|XMLHttpRequest|setInterval|setTimeout/.test(IMPORT_JS_SRC),
      'no fetch/XHR, no timers');
  });

  it('S3: neither file contains http:// or https:// literals (no external assets)', () => {
    assert.ok(!IMPORT_HTML_SRC.includes('http://'), 'html must not reference external origins');
    assert.ok(!IMPORT_HTML_SRC.includes('https://'), 'html must not reference external origins');
    assert.ok(!IMPORT_JS_SRC.includes('http://'), 'js must not reference external origins');
    assert.ok(!IMPORT_JS_SRC.includes('https://'), 'js must not reference external origins');
  });

  it('S4: the storage-failure branch exists in the shipped file', () => {
    assert.ok(
      IMPORT_JS_SRC.includes('Could not save — storage full or blocked.'),
      'a failed setItem must render its own notice, not die silently'
    );
  });

  it('S5: the added count is text-set based, never position sliced (fix round 2)', () => {
    assert.ok(IMPORT_JS_SRC.includes('existingTexts'),
      'the added set must be computed by text membership');
    assert.ok(!IMPORT_JS_SRC.includes('slice(existing.length)'),
      'the position slice miscounts once the 200 cap trims the front — banned (mergeTodos\' own cap slice stays allowed)');
  });
});
