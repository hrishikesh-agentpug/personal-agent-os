/**
 * The poll path's maybeNotify (public/app.js) notifies a brand-new
 * conversation only when it arrives already failed (2026-12-10): an alarm card
 * (release-flow pages) is born failed with no earlier state, and must notify.
 * A new done card still only seeds, and the first scan never notifies. Twin of
 * NotificationPlanner.plan on Android (pinned by its JVM test). Executes the
 * REAL maybeNotify slice with stubbed globals (the slice-execute idiom).
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..');
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

function sliceFunction(name: string): string {
  const at = APP_SRC.indexOf(`\nfunction ${name}(`);
  assert.notEqual(at, -1, `function ${name} not found`);
  const end = APP_SRC.indexOf('\n}', at + 1);
  return APP_SRC.slice(at + 1, end + 2);
}

interface Shown { title: string; body: string; tag: string }

function harness() {
  const shown: Shown[] = [];
  const env = {
    notifSeen: new Map(),
    notifFirstScan: true,
    pushSubscribed: false,
    document: { hidden: true },
    notificationsOn: () => true,
    conversationLines: (c: { title?: string; next_action?: string }) => ({ title: c.title ?? 'T', nextAction: c.next_action ?? '' }),
    firstSentence: (s: string) => s,
    stripInternalLogLines: (s: string) => s,
    plainAnswerSnippet: (s: string) => s,
    showNotif: (title: string, body: string, tag: string) => { shown.push({ title, body, tag }); },
  };
  const fnSrc = sliceFunction('maybeNotify');
  // eslint-disable-next-line no-new-func
  const make = new Function(...Object.keys(env), `let notifFirstScanBox = notifFirstScan;
    ${fnSrc.replace(/notifFirstScan/g, 'notifFirstScanBox')}
    return maybeNotify;`);
  const maybeNotify = make(...Object.values(env)) as (cs: unknown[]) => void;
  return { maybeNotify, shown };
}

describe('maybeNotify: a new conversation that arrives failed notifies', () => {
  it('F1: first scan seeds; then a new failed card notifies once, a new done card does not', () => {
    const { maybeNotify, shown } = harness();
    maybeNotify([{ conversation_id: 'vi-1', state: 'running', pending_input_count: 0, title: 'Weekly' }]);
    assert.equal(shown.length, 0, 'the first scan never notifies');
    maybeNotify([
      { conversation_id: 'vi-1', state: 'running', pending_input_count: 0, title: 'Weekly' },
      { conversation_id: 'vi-3', state: 'failed', pending_input_count: 0, title: 'Release flow alarm: off-host not-started', result_summary: 'Check: off-host' },
      { conversation_id: 'vi-4', state: 'done', pending_input_count: 0, title: 'Nightly report', result_summary: 'ok' },
    ]);
    assert.equal(shown.length, 1, JSON.stringify(shown));
    assert.equal(shown[0].title, 'Didn’t work — Release flow alarm: off-host not-started');
    assert.equal(shown[0].tag, 'pa-vi-3');
  });

  it('F2: a known conversation that turns failed still notifies once (unchanged)', () => {
    const { maybeNotify, shown } = harness();
    maybeNotify([{ conversation_id: 'vi-1', state: 'running', pending_input_count: 0, title: 'Weekly' }]);
    maybeNotify([{ conversation_id: 'vi-1', state: 'failed', pending_input_count: 0, title: 'Weekly', result_summary: 'x' }]);
    maybeNotify([{ conversation_id: 'vi-1', state: 'failed', pending_input_count: 0, title: 'Weekly', result_summary: 'x' }]);
    assert.equal(shown.length, 1);
  });
});
