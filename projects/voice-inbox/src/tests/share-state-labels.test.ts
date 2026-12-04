/**
 * WP-B1 (request-status wave, 2026-11-11): the PUBLIC shared page (/s/:token)
 * must show the canonical task-state words and never a raw machine token.
 * share.js's STATE_LABELS drifts from ledger.ts's TASK_STATE_LABELS otherwise
 * (a received/transcribing/routed turn used to read "Sent"), and a state
 * outside the nine used to render the raw token ("paused").
 *
 * Two pins:
 *   L1 — the parsed STATE_LABELS rows deep-equal the run-time TASK_STATE_LABELS
 *        (namespace import: the contract source is ledger.ts, committed WP-01).
 *   L2 — a built stateLabel() shows the canonical word for a known state and
 *        UNKNOWN_TASK_STATE_LABEL exactly ("Unknown", logged ONCE per unknown
 *        state via a recording fake console) for a state outside the nine, and
 *        the two raw-token fallback expressions are gone from share.js.
 *
 * The ledger exports are reached through a namespace import read at run time
 * (never a named import) so this file stays compile-clean across wave ordering.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as ledgerModule from '../ledger.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const SHARE_JS = join(PKG_ROOT, 'public', 'share.js');

const ledgerExports = ledgerModule as unknown as Record<string, unknown>;
const runtimeLabels = ledgerExports['TASK_STATE_LABELS'] as Record<string, string>;
const runtimeUnknown = ledgerExports['UNKNOWN_TASK_STATE_LABEL'] as string;

function sliceBlockConst(src: string, name: string): string {
  const m = new RegExp(`^const ${name} = \\{[\\s\\S]*?\\n\\};`, 'm').exec(src);
  assert.ok(m, `const ${name} block not found in share.js source`);
  return m[0];
}

function sliceConstLine(src: string, name: string): string {
  const m = new RegExp(`^const ${name} = .+;$`, 'm').exec(src);
  assert.ok(m, `const ${name} not found in share.js source`);
  return m[0];
}

/** The whole `function <name>(…) { … }` — from the anchor to its top-level
 *  closing brace (stateLabel's body has no column-0 `}` inside it). */
function sliceTopLevelFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `function ${name} not found in share.js source`);
  const close = src.indexOf('\n}', start);
  assert.ok(close !== -1, `function ${name} closing brace not found`);
  return src.slice(start, close + 2);
}

describe('share state labels (WP-B1)', () => {
  it('L1: share.js STATE_LABELS deep-equals the run-time TASK_STATE_LABELS', () => {
    const src = readFileSync(SHARE_JS, 'utf8');
    const block = /\nconst STATE_LABELS = \{([\s\S]*?)\};/.exec(src);
    assert.ok(block, 'STATE_LABELS block not found in share.js');
    const parsed: Record<string, string> = {};
    for (const row of block[1].matchAll(/^\s*([a-z_]+): '([^']*)',?$/gm)) {
      parsed[row[1]] = row[2];
    }
    assert.ok(Object.keys(parsed).length > 0, 'no STATE_LABELS rows parsed');
    assert.deepStrictEqual(parsed, runtimeLabels);
  });

  it('L2: stateLabel() shows canonical words, Unknown (warned once) for unknown states, and the raw-token fallbacks are gone', () => {
    const src = readFileSync(SHARE_JS, 'utf8');
    const labelsBlock = sliceBlockConst(src, 'STATE_LABELS');
    const unknownConst = sliceConstLine(src, 'UNKNOWN_STATE_LABEL');
    const stateLabelFn = sliceTopLevelFn(src, 'stateLabel');

    const warns: unknown[][] = [];
    const fakeConsole = { warn: (...args: unknown[]) => { warns.push(args); } };
    const build = new Function('console', `${labelsBlock}\n${unknownConst}\n${stateLabelFn}\nreturn stateLabel;`);
    const stateLabel = build(fakeConsole) as (state: string) => string;

    assert.strictEqual(stateLabel('done'), 'Done');
    assert.strictEqual(stateLabel('paused'), runtimeUnknown);
    assert.strictEqual(stateLabel('paused'), runtimeUnknown);
    assert.strictEqual(warns.length, 1, 'exactly one console.warn for the repeated unknown state');

    assert.ok(
      !src.includes('STATE_LABELS[task.state] || task.state'),
      'renderTurn still falls back to the raw task.state token',
    );
    assert.ok(
      !src.includes('STATE_LABELS[summary.state] || summary.state'),
      'the summary status still falls back to the raw summary.state token',
    );
  });
});
