/**
 * Reply-time label (2026-10-28 reply-timestamp brief): every answered turn
 * shows WHEN the reply was produced, in the viewer's local zone — time only
 * on the same local calendar day, weekday + date + time on an older day, ''
 * for an unparsable stamp. replyTimestamp picks the ledger event ts (last
 * task.completed preferred over task.result_ready) and yields null while
 * result_summary is falsy. These execute the REAL functions sliced out of
 * public/app.js (the slice-execute idiom, same harness as read-state.test.ts),
 * plus source pins for the two render sites.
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

/** A top-level `function <name>(` through the first column-0 `}`. */
function sliceFunction(name: string): string {
  const at = APP_SRC.indexOf(`\nfunction ${name}(`);
  assert.notEqual(at, -1, `function ${name} not found in public/app.js`);
  const end = APP_SRC.indexOf('\n}', at + 1);
  assert.notEqual(end, -1, `function ${name} has no closing brace`);
  return APP_SRC.slice(at + 1, end + 2);
}

function loadFns(): {
  replyTimeLabel: (iso: string, nowMs?: number) => string;
  replyTimestamp: (task: any) => string | null;
} {
  return new Function(
    sliceFunction('replyTimeLabel') +
      '\n' +
      sliceFunction('replyTimestamp') +
      '\n; return { replyTimeLabel, replyTimestamp };'
  )() as {
    replyTimeLabel: (iso: string, nowMs?: number) => string;
    replyTimestamp: (task: any) => string | null;
  };
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

describe('reply time label (reply-timestamp brief, 2026-10-28)', () => {
  const { replyTimeLabel, replyTimestamp } = loadFns();

  it('same local calendar day as nowMs -> time only, no weekday or date', () => {
    // Local 28 Oct 2026 (the brief's example day): reply at 16:30 local,
    // "now" 20:00 local. nowMs is explicit — never Date.now().
    const reply = new Date(2026, 9, 28, 16, 30, 0);
    const nowMs = new Date(2026, 9, 28, 20, 0, 0).getTime();
    const label = replyTimeLabel(reply.toISOString(), nowMs);
    assert.ok(label.length > 0, 'same-day label must not be empty');
    for (const w of WEEKDAYS) {
      assert.ok(!label.includes(w), `same-day label must not contain weekday ${w}: got "${label}"`);
    }
    for (const m of MONTHS) {
      assert.ok(!label.includes(m), `same-day label must not contain month ${m}: got "${label}"`);
    }
    assert.equal(
      label,
      reply.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      'same-day label is exactly the locale time string'
    );
  });

  it('different local day -> contains the short weekday name', () => {
    const reply = new Date(2026, 9, 27, 16, 30, 0); // the day before the brief's example day
    const nowMs = new Date(2026, 9, 28, 20, 0, 0).getTime();
    const label = replyTimeLabel(reply.toISOString(), nowMs);
    const expectedWeekday = WEEKDAYS[reply.getDay()];
    assert.ok(
      label.includes(expectedWeekday),
      `label "${label}" must contain the weekday ${expectedWeekday}`
    );
    assert.ok(label.includes(','), 'different-day label joins date and time with a comma');
  });

  it('invalid ISO string -> empty string', () => {
    const nowMs = new Date(2026, 9, 28, 20, 0, 0).getTime();
    assert.equal(replyTimeLabel('not-a-timestamp', nowMs), '');
  });

  it('replyTimestamp prefers the last task.completed event over task.result_ready', () => {
    const ts = replyTimestamp({
      result_summary: 'Done.',
      state: 'done',
      events: [
        { kind: 'task.result_ready', ts: '2026-10-28T10:00:00.000Z' },
        { kind: 'task.completed', ts: '2026-10-28T10:01:00.000Z' },
      ],
    });
    assert.equal(ts, '2026-10-28T10:01:00.000Z');
  });

  it('replyTimestamp returns null when result_summary is falsy', () => {
    assert.equal(
      replyTimestamp({
        result_summary: '',
        state: 'done',
        events: [{ kind: 'task.completed', ts: '2026-10-28T10:01:00.000Z' }],
      }),
      null,
      'no answer -> no reply time'
    );
    assert.equal(replyTimestamp({ state: 'running', events: [] }), null);
  });

  it('the render sites consult replyTimestamp over replyTimeLabel (source pins, 2026-12-06 turn-timing)', () => {
    // The earlier-turn recap header keeps the bare reply-time stamp.
    assert.equal(
      (APP_SRC.match(/replyTimeLabel\(rts\)/g) ?? []).length,
      1,
      'replyTimeLabel(rts) must remain at the earlier-turn recap header'
    );
    // The turn card's site became the turn-timing line, which still runs the
    // answer through replyTimeLabel inside turnTimingLabel — same format
    // guarantees, one computation for every answered turn.
    assert.ok(
      !APP_SRC.includes("class: 'meta reply-time'"),
      'the bare .meta.reply-time line is replaced by the .turn-timing line'
    );
    assert.ok(
      APP_SRC.includes('function turnTimingLabel(') && APP_SRC.includes('replyTimeLabel('),
      'turnTimingLabel must render the reply stamp through replyTimeLabel'
    );
  });

  // Keep AnyFn referenced (type surface parity with sibling harness files).
  void (0 as unknown as AnyFn);
});
