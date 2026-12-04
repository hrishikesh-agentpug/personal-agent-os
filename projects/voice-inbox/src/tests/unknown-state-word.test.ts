/**
 * An unknown task state reads "Unknown" (WP-T3, 2026-11-11): a state outside
 * the ledger's nine renders UNKNOWN_STATE_TEXT and is logged ONCE per distinct
 * state per page via console.warn — never a word that claims progress. These
 * execute the REAL functions sliced out of public/app.js (the slice-execute
 * idiom, same as read-state.test.ts) inside a fresh sandbox with a recording
 * fake console, plus a source pin tying STATE_TEXT to the run-time
 * TASK_STATE_LABELS of src/ledger.ts (namespace import, read at run time).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as ledgerModule from '../ledger.js';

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

const RUNTIME_LABELS = (ledgerModule as unknown as Record<string, unknown>)['TASK_STATE_LABELS'] as Record<string, string>;
const RUNTIME_UNKNOWN = (ledgerModule as unknown as Record<string, unknown>)['UNKNOWN_TASK_STATE_LABEL'] as string;

/** A fresh sandbox per `it`: the sliced vocabulary + a recording fake console. */
function makeSandbox(): { stateWord: AnyFn; threadStatusWord: AnyFn; warns: unknown[][] } {
  const warns: unknown[][] = [];
  const fakeConsole = { warn: (...args: unknown[]) => { warns.push(args); } };
  const factory = new Function(
    'console',
    [
      sliceConst('STATE_TEXT'),
      sliceConst('UNKNOWN_STATE_TEXT'),
      sliceConst('WAITING_SUBSTATE_TEXT'),
      sliceConst('THREAD_STATUS_TEXT'),
      sliceFunction('phaseFromStep'),
      sliceFunction('stateWord'),
      sliceFunction('threadStatusWord'),
    ].join('\n') + '\nreturn { stateWord, threadStatusWord };'
  );
  const sandbox = factory(fakeConsole) as { stateWord: AnyFn; threadStatusWord: AnyFn };
  return { stateWord: sandbox.stateWord, threadStatusWord: sandbox.threadStatusWord, warns };
}

describe('unknown state word (app.js, WP-T3)', () => {
  it('U1: stateWord of a state outside the nine reads Unknown, no accent', () => {
    const { stateWord } = makeSandbox();
    assert.deepEqual(stateWord('paused'), { text: 'Unknown', accent: false });
  });

  it('U2: an unknown state is logged once per distinct state per page', () => {
    const { stateWord, warns } = makeSandbox();
    stateWord('paused');
    stateWord('paused');
    stateWord('zzz');
    assert.equal(warns.length, 2, 'one warn per distinct state: paused once, zzz once');
    assert.ok(warns[0].includes('paused'), 'the first warn names the state');
  });

  it('U3: the nine known states keep their words and log nothing', () => {
    const { stateWord, warns } = makeSandbox();
    const cases: Array<[string, string | null, { text: string; accent: boolean }]> = [
      ['received', null, { text: 'Recorded', accent: false }],
      ['transcribing', null, { text: 'Transcribing', accent: false }],
      ['routed', null, { text: 'Routed', accent: false }],
      ['running', null, { text: 'Running', accent: false }],
      ['awaiting_input', null, { text: 'Needs You', accent: true }],
      ['transcribe_failed', null, { text: 'Couldn’t hear that', accent: false }],
      ['done', null, { text: 'Done', accent: false }],
      ['failed', null, { text: 'Didn’t work', accent: false }],
      ['cancelled', null, { text: 'Cancelled', accent: false }],
    ];
    for (const [state, step, want] of cases) {
      assert.deepEqual(stateWord(state, step), want, state);
    }
    assert.equal(warns.length, 0, 'a known state never warns');
  });

  it('U4: STATE_TEXT equals the ledger’s TASK_STATE_LABELS, and the unknown word matches it', () => {
    assert.ok(APP_SRC.includes("const UNKNOWN_STATE_TEXT = 'Unknown';"),
      'app.js must carry const UNKNOWN_STATE_TEXT = \'Unknown\'');
    const lit = /\nconst UNKNOWN_STATE_TEXT = '([^']*)';/.exec(APP_SRC);
    assert.ok(lit, 'UNKNOWN_STATE_TEXT literal not found');
    assert.equal(lit[1], RUNTIME_UNKNOWN, 'the client unknown word equals UNKNOWN_TASK_STATE_LABEL');
    const litMatch = /\nconst STATE_TEXT = \{([\s\S]*?)\};/.exec(APP_SRC);
    assert.ok(litMatch, 'STATE_TEXT literal not found in public/app.js');
    const rows: Record<string, string> = {};
    for (const m of litMatch[1].matchAll(/^\s*([a-z_]+): '([^']*)',?$/gm)) {
      rows[m[1]] = m[2];
    }
    assert.deepEqual(rows, RUNTIME_LABELS);
  });

  it('U5: a thread with no token falls back to its newest task word — Unknown for a foreign state', () => {
    const { threadStatusWord } = makeSandbox();
    assert.equal(threadStatusWord({ status: null, state: 'paused' }), 'Unknown');
  });
});
