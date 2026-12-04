/**
 * The conversation footer's interrupt gating (2026-10-29, deprecation-agent UI
 * gap): the interrupt affordance must follow the TURN *and* the RUN. A
 * terminal turn whose detached background run is still live keeps its stop
 * control, and its mic label says what is actually true — the three states
 * (running turn / finished turn with live background work / finished turn)
 * never share a label. Executes the REAL `recordFooter` sliced out of
 * public/app.js with stubbed collaborators (the slice-execute idiom, same
 * harness as reply-time-label.test.ts).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

/** A top-level `function <name>(` through the first column-0 `}`. */
function sliceFunction(name: string): string {
  const at = APP_SRC.indexOf(`\nfunction ${name}(`);
  assert.notEqual(at, -1, `function ${name} not found in public/app.js`);
  const end = APP_SRC.indexOf('\n}', at + 1);
  assert.notEqual(end, -1, `function ${name} has no closing brace`);
  return APP_SRC.slice(at + 1, end + 2);
}

/** A top-level `const <name> = [...]` declaration, verbatim. */
function sliceConst(name: string): string {
  const at = APP_SRC.indexOf(`const ${name} = [`);
  assert.notEqual(at, -1, `const ${name} not found in public/app.js`);
  const end = APP_SRC.indexOf('];', at);
  assert.notEqual(end, -1, `const ${name} has no closing bracket`);
  return APP_SRC.slice(at, end + 2);
}

interface FooterFixture {
  mic: { label: string | null };
  used: string;
}

/**
 * Load the REAL recordFooter with every collaborator stubbed. `micButton`'s
 * stub records the accessible name set on it; the right-hand controls are
 * marker stubs so the test can assert which one the footer chose.
 */
function loadRecordFooter(): (conv: Record<string, unknown> | null) => FooterFixture {
  const src = [
    sliceConst('TERMINAL_STATES'),
    sliceFunction('isTerminal'),
    // recordFooter's collaborators — markers the assertions read back.
    `function h(tag, attrs, ...children) { return { tag, attrs, children }; }
     function micButton(size, conv) {
       return { _mic: true, _label: null, setAttribute(k, v) { if (k === 'aria-label') this._label = v; } };
     }
     function stopControl(conv) { return { _marker: 'stopControl' }; }
     function attachButton(conv) { return { _marker: 'attachButton' }; }
     function moreActionsButton(conv) { return { _marker: 'moreActionsButton' }; }
     function keyboardIcon() { return { _icon: 'keyboard' }; }
     function imageIcon() { return { _icon: 'image' }; }
     function docIcon() { return { _icon: 'doc' }; }
     function openComposer(opts) {}
     function replySteerMode(conv) { return undefined; }`,
    sliceFunction('recordFooter'),
    `\n; return function (conv) {
       const el = recordFooter(conv);
       const mic = el.children[0].children[1].children[0];
       const extras = el.children[0].children[2];
       return { mic: { label: mic._label }, used: extras.children[0]._marker };
     };`,
  ].join('\n');
  return new Function(src)() as (conv: Record<string, unknown> | null) => FooterFixture;
}

const RUNNING_LABEL = 'Tap to interrupt with a new instruction';
const REPLY_LABEL = 'Tap to reply into this conversation';

describe('footer interrupt gating (terminal turn, live background run)', () => {
  const recordFooter = loadRecordFooter();

  it('P1: a terminal turn with a live run keeps the interrupt affordance, labelled honestly', () => {
    const out = recordFooter({
      conversation_id: 'c1', state: 'done', latest_task_id: 'vi-aaaaaaaaaaaa',
      orchestration_active: true,
    });
    assert.equal(out.used, 'stopControl', 'a live background run must keep the stop control on a terminal turn');
    assert.ok(out.mic.label, 'the mic must carry an accessible name');
    assert.notEqual(out.mic.label, RUNNING_LABEL, 'a terminal turn is not a running turn — no interrupt label');
    assert.notEqual(out.mic.label, REPLY_LABEL, 'a live run means the plain reply label would hide the work');
  });

  it('P1b: the same terminal turn with no live run shows the plain reply affordance', () => {
    const out = recordFooter({
      conversation_id: 'c1', state: 'done', latest_task_id: 'vi-aaaaaaaaaaaa',
      orchestration_active: false,
    });
    assert.equal(out.used, 'attachButton', 'no live run, no stop control');
    assert.equal(out.mic.label, REPLY_LABEL);
  });

  it('P2: a running turn is unchanged — interrupt label + stop control', () => {
    const out = recordFooter({
      conversation_id: 'c1', state: 'running', latest_task_id: 'vi-aaaaaaaaaaaa',
    });
    assert.equal(out.used, 'stopControl');
    assert.equal(out.mic.label, RUNNING_LABEL);
  });

  it('P3: a failed turn with a live run also keeps the stop control (the stop is legal there)', () => {
    const out = recordFooter({
      conversation_id: 'c1', state: 'failed', latest_task_id: 'vi-aaaaaaaaaaaa',
      orchestration_active: true,
    });
    assert.equal(out.used, 'stopControl');
    assert.notEqual(out.mic.label, REPLY_LABEL);
  });
});
