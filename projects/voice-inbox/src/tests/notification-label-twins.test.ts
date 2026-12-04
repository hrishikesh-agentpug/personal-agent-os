/**
 * Notification + System-surface label twins (request-status wave, WP-T4):
 * the poll-notification title prefix and the System surface's word for the
 * `needs you` state token read the canonical word "Needs You" (orchestrator
 * decision 2026-11-10). Pinned byte-equal to ledger.ts TASK_STATE_LABELS.
 * The collapsed Activity summary's lowercase count phrase ("1 needs you") and
 * "Nothing needs you." are sentence text, not status words — they stay.
 * Reads the REAL sources: public/app.js slices (the slice-execute idiom) and
 * the Android notification sources, which ship with the next APK build
 * (source only, not released in this wave).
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
const PLANNER_SRC = readFileSync(
  join(PKG_ROOT, 'android', 'app', 'src', 'main', 'java', 'com', 'personalagentos', 'voiceinbox', 'NotificationPlanner.java'),
  'utf8',
);
const SERVICE_SRC = readFileSync(
  join(PKG_ROOT, 'android', 'app', 'src', 'main', 'java', 'com', 'personalagentos', 'voiceinbox', 'NotificationService.java'),
  'utf8',
);

// TASK_STATE_LABELS is read through the namespace import AT RUN TIME, never a
// named import: a named import of an export a parallel wave may still be
// landing would fail the noEmitOnError build for every builder in the tree.
const TASK_STATE_LABELS = (ledgerModule as unknown as Record<string, unknown>)['TASK_STATE_LABELS'] as Record<string, string>;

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

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function count(haystack: string, needle: string): number {
  let n = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    n += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return n;
}

describe('notification + System-surface label twins (app.js, Android sources)', () => {
  it('N1: maybeNotify title prefixes read the canonical TASK_STATE_LABELS words', () => {
    const slice = sliceFunction('maybeNotify');
    assert.equal(count(slice, `'Needs You — '`), 2, `exactly two 'Needs You — ' literals (head + title), got ${count(slice, `'Needs You — '`)}`);
    assert.equal(count(slice, `'Didn’t work — '`), 2, `exactly two 'Didn’t work — ' literals (head + title), got ${count(slice, `'Didn’t work — '`)}`);
    assert.ok(!slice.includes('Needs you —'), 'no lowercase Needs you title anywhere in maybeNotify');
    assert.equal(TASK_STATE_LABELS.awaiting_input + ' — ', 'Needs You — ', 'ledger awaiting_input label is the canonical word');
    assert.equal(TASK_STATE_LABELS.failed + ' — ', 'Didn’t work — ', 'ledger failed label is the canonical word');
  });

  it('N2: NotificationPlanner.java title prefixes read the canonical words', () => {
    assert.ok(PLANNER_SRC.includes('"Needs You — " + displayTitle(c)'), 'needs-you title literal');
    assert.ok(PLANNER_SRC.includes('"Didn’t work — " + displayTitle(c)'), 'failed title literal');
    assert.ok(!PLANNER_SRC.includes('Needs you —'), 'no lowercase Needs you title anywhere (comments included)');
  });

  it('N3: NotificationService.java channel name reads the canonical word', () => {
    assert.ok(SERVICE_SRC.includes('NotificationPlanner.CHANNEL_NEEDS_YOU, "Needs You",'), 'needs-you channel name');
    assert.ok(!SERVICE_SRC.includes('"Needs you"'), 'no lowercase channel name anywhere');
  });

  it('N4: the System surface word, tier, summary and chip read the canonical word', () => {
    const { systemStateWord, systemActivityTier, systemActivitySummary } = new Function(
      sliceFunction('systemStateWord') +
      '\n' +
      sliceFunction('systemActivityTier') +
      '\n' +
      sliceFunction('systemActivitySummary') +
      '\nreturn { systemStateWord, systemActivityTier, systemActivitySummary };'
    )() as {
      systemStateWord: (s: string) => string;
      systemActivityTier: (item: { kind: string; state: string }) => string;
      systemActivitySummary: (items: Array<{ kind: string; state: string; at: string }>) => string;
    };
    assert.equal(systemStateWord('needs you'), TASK_STATE_LABELS.awaiting_input, `systemStateWord('needs you') is the ledger label`);
    assert.equal(systemActivityTier({ kind: 'lane', state: 'needs you' }), 'problem', 'needs-you row stays a problem row');
    assert.ok(
      systemActivitySummary([{ kind: 'lane', state: 'needs you', at: '' }]).includes('1 needs you'),
      'collapsed summary keeps the lowercase count phrase (relativeTime not called for an empty at)',
    );
    assert.ok(!APP_SRC.includes(`'Needs you'`), "no 'Needs you' single-quoted word anywhere in app.js");
    assert.ok(!APP_SRC.includes(`"Needs you"`), 'no "Needs you" double-quoted word anywhere in app.js');
  });
});
