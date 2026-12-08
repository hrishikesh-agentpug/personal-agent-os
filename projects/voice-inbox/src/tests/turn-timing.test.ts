/**
 * Turn timing (2026-12-06 turn-timing): one always-on readout per finished
 * turn — when it was asked, when the reply landed, how long the turn ran in
 * all, plus a queue clause only when the wait to start reached 60 s, and
 * stopped/failed forms for unanswered turns. Per-part arrival line: when the
 * part was shared and how far into the turn that was — never a per-part
 * duration. The three helpers are pure client-side computations over the
 * data the 4-second poll already delivers (no server change).
 *
 * These execute the REAL functions sliced out of public/app.js (the
 * slice-execute idiom, same harness as reply-time-label.test.ts), with fixed
 * clocks — never Date.now() relatives. Terminal turns only: a terminal
 * turnTiming needs no real now, and turnTimingLabel takes nowMs explicitly.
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

/** Local wall-clock ISO stamps — fixed, never Date.now() relatives. */
const iso = (y: number, mo: number, d: number, h: number, mi = 0, s = 0): string =>
  new Date(y, mo, d, h, mi, s).toISOString();

// The timing shape comes back from a sliced Function eval, so it is `any`
// here — the assertions below pin the concrete fields.
function loadFns(): {
  duration: (ms: number) => string;
  clockTime: (isoStr: string) => string;
  replyTimeLabel: (isoStr: string, nowMs?: number) => string;
  replyTimestamp: (task: any) => string | null;
  turnTiming: (task: any) => any;
  turnTimingLabel: (task: any, timing: any, nowMs?: number) => string;
  partTimingLabel: (part: any, timing: any) => string | null;
  turnTimingTitle: (timing: any) => string;
} {
  // isTerminal is a one-liner over TERMINAL_STATES; both are provided here so
  // the sliced turnTiming resolves it without slicing the whole file.
  const preamble = `var TERMINAL_STATES = ['done', 'failed', 'cancelled', 'transcribe_failed'];\n`
    + sliceFunction('isTerminal');
  return new Function(
    preamble + '\n' +
    ['duration', 'clockTime', 'replyTimeLabel', 'timingStamp', 'replyTimestamp', 'isSteerMarkerEvent',
      'isWorkProgressEvent', 'turnTiming', 'turnTimingLabel', 'partTimingLabel', 'turnTimingTitle']
      .map(sliceFunction).join('\n') +
    '\n; return { duration, clockTime, replyTimeLabel, replyTimestamp, turnTiming, turnTimingLabel, partTimingLabel, turnTimingTitle };'
  )() as any;
}

// --- fixtures ----------------------------------------------------------------

/** A done turn: asked 21:04, first work step 21:05:05, completed 21:06:40. */
function doneTask(extra: Record<string, any> = {}): Record<string, any> {
  return {
    task_id: 'vi-t000000001',
    state: 'done',
    created_at: iso(2026, 11, 7, 21, 4, 12),
    updated_at: iso(2026, 11, 7, 21, 6, 40),
    result_summary: 'All done.',
    events: [
      { kind: 'task.received', ts: iso(2026, 11, 7, 21, 4, 15) },
      { kind: 'task.progress', payload: { step: 'Working on it' }, ts: iso(2026, 11, 7, 21, 5, 5) },
      { kind: 'task.completed', ts: iso(2026, 11, 7, 21, 6, 40) },
    ],
    ...extra,
  };
}

const NOW = new Date(2026, 11, 7, 22, 0, 0).getTime(); // fixed "now": same local day

/** The locale clock stamp the sliced clockTime() itself would produce. */
const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The bare stamp in replyTimeLabel's own words (unpadded hour, same-day) —
 *  what every timing-feature stamp must read like after the one-clock-style
 *  fix (F-O1). Independent of the implementation's formatter choice. */
const bareStamp = (ms: number): string =>
  new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

describe('turn timing helpers (2026-12-06 turn-timing)', () => {
  const fns = loadFns();

  it('TT1 a single done turn: asked = created_at, start = first work step, reply = completed event', () => {
    const t = fns.turnTiming(doneTask());
    const asked = Date.parse(iso(2026, 11, 7, 21, 4, 12));
    const start = Date.parse(iso(2026, 11, 7, 21, 5, 5));
    const reply = Date.parse(iso(2026, 11, 7, 21, 6, 40));
    assert.equal(t.askedMs, asked);
    assert.equal(t.startMs, start);
    assert.equal(t.replyMs, reply);
    assert.equal(t.endMs, Date.parse(iso(2026, 11, 7, 21, 6, 40)), 'a terminal turn ends at updated_at');
    assert.equal(t.queueMs, start - asked);
    assert.equal(t.workMs, t.endMs - start);
    assert.equal(t.totalMs, t.endMs - asked);
  });

  it('TT2 a batched turn asks at the EARLIEST member, never the anchor created_at', () => {
    const t = fns.turnTiming(doneTask({
      created_at: iso(2026, 11, 7, 21, 3, 30), // anchor: the LAST message of the batch
      turn_requests: [
        { created_at: iso(2026, 11, 7, 21, 3, 30) },
        { created_at: iso(2026, 11, 7, 21, 2, 10) }, // the real ask
      ],
    }));
    assert.equal(t.askedMs, Date.parse(iso(2026, 11, 7, 21, 2, 10)));
  });

  it('TT3 the label reads "Asked … · replied … · …" with the queue clause only at >= 60 s', () => {
    const timing = fns.turnTiming(doneTask()); // queue 53s
    const expected = 'Asked ' + bareStamp(timing.askedMs)
      + ' · replied ' + fns.replyTimeLabel(new Date(timing.replyMs).toISOString(), NOW)
      + ' · ' + fns.duration(timing.totalMs);
    const label = fns.turnTimingLabel(doneTask(), timing, NOW);
    assert.equal(label, expected, 'under 60 s the line stays three parts: ' + label);
    assert.ok(!label.includes('waiting to start'), label);

    // Same turn, work started a minute later: the queue clause appears.
    const late = doneTask({
      events: [
        { kind: 'task.received', ts: iso(2026, 11, 7, 21, 4, 15) },
        { kind: 'task.progress', payload: { step: 'Working on it' }, ts: iso(2026, 11, 7, 21, 5, 30) },
        { kind: 'task.completed', ts: iso(2026, 11, 7, 21, 6, 40) },
      ],
    });
    const lateTiming = fns.turnTiming(late);
    assert.ok(lateTiming.queueMs >= 60000, 'fixture must actually cross the 60 s line');
    const lateLabel = fns.turnTimingLabel(late, lateTiming, NOW);
    assert.equal(lateLabel,
      'Asked ' + bareStamp(lateTiming.askedMs)
      + ' · replied ' + fns.replyTimeLabel(new Date(lateTiming.replyMs).toISOString(), NOW)
      + ' · ' + fns.duration(lateTiming.totalMs)
      + ' (' + fns.duration(lateTiming.queueMs) + ' of it waiting to start)',
      lateLabel);
  });

  it('TT4 a turn from an earlier day carries its date on the ASKED stamp too (both stamps date)', () => {
    const tomorrow = NOW + 24 * 3600 * 1000; // fixed "now": the next local day
    const timing = fns.turnTiming(doneTask());
    const label = fns.turnTimingLabel(doneTask(), timing, tomorrow);
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(timing.askedMs).getDay()];
    // The asked stamp must be replyTimeLabel's dated form, never a bare clock
    // that reads as today; the replied stamp keeps its date as before.
    assert.ok(label.startsWith('Asked ' + weekday), 'the asked stamp names the weekday: ' + label);
    assert.ok(label.slice('Asked '.length).startsWith(fns.replyTimeLabel(new Date(timing.askedMs).toISOString(), tomorrow)),
      'the asked stamp is replyTimeLabel(iso, now) of the ask: ' + label);
    assert.ok(label.includes(' · replied ' + fns.replyTimeLabel(new Date(timing.replyMs).toISOString(), tomorrow) + ' · '),
      'the replied stamp keeps its dated form: ' + label);
  });

  it('TT5 a cancelled turn says "stopped after", a failed one "failed after"; neither says replied', () => {
    const cancelled = fns.turnTimingLabel(doneTask({ state: 'cancelled', result_summary: '' }), fns.turnTiming({ ...doneTask({ state: 'cancelled', result_summary: '' }) }), NOW);
    assert.match(cancelled, /^Asked .+ · stopped after /, cancelled);
    assert.ok(!cancelled.includes('replied'), cancelled);
    const failed = fns.turnTimingLabel(doneTask({ state: 'failed', result_summary: '' }), fns.turnTiming(doneTask({ state: 'failed', result_summary: '' })), NOW);
    assert.match(failed, /^Asked .+ · failed after /, failed);
    assert.ok(failed.includes(' · failed after ' + fns.duration(Date.parse(iso(2026, 11, 7, 21, 6, 40)) - Date.parse(iso(2026, 11, 7, 21, 4, 12)))), failed);
  });

  it('TT6 with no work events the start falls back to created_at (queue 0)', () => {
    const t = fns.turnTiming(doneTask({ events: [{ kind: 'task.completed', ts: iso(2026, 11, 7, 21, 6, 40) }] }));
    assert.equal(t.startMs, Date.parse(iso(2026, 11, 7, 21, 4, 12)));
    assert.equal(t.queueMs, 0);
    const label = fns.turnTimingLabel(doneTask({ events: [{ kind: 'task.completed', ts: iso(2026, 11, 7, 21, 6, 40) }] }), t, NOW);
    assert.ok(!label.includes('waiting to start'), label);
  });

  it('TT7 live_input echoes and steer markers are never work start', () => {
    const t = fns.turnTiming(doneTask({
      events: [
        { kind: 'task.received', ts: iso(2026, 11, 7, 21, 4, 15) },
        { kind: 'task.progress', payload: { live_input: true, step: 'listening' }, ts: iso(2026, 11, 7, 21, 4, 20) },
        { kind: 'task.progress', payload: { steer_outcome: 'queued' }, ts: iso(2026, 11, 7, 21, 4, 30) },
        { kind: 'task.progress', payload: { step: 'Working on it' }, ts: iso(2026, 11, 7, 21, 5, 5) },
        { kind: 'task.completed', ts: iso(2026, 11, 7, 21, 6, 40) },
      ],
    }));
    assert.equal(t.startMs, Date.parse(iso(2026, 11, 7, 21, 5, 5)));
  });

  it('TT8 a running turn gets no label (the work block counts up — no fourth line)', () => {
    const running = doneTask({ state: 'running', result_summary: '', updated_at: iso(2026, 11, 7, 21, 5, 0) });
    assert.equal(fns.turnTimingLabel(running, fns.turnTiming(running), NOW), '');
  });

  it('TT9 unparsable/missing stamps degrade quietly: no line, never NaN or Invalid Date', () => {
    const broken = doneTask({ created_at: 'not-a-timestamp', updated_at: 'also-bad' });
    const t = fns.turnTiming(broken);
    const label = fns.turnTimingLabel(broken, t, NOW);
    assert.equal(label, '', 'no parsable ask stamp -> the line is omitted');
    const text = label + (fns.partTimingLabel({ at: 'garbage' }, t) ?? '') + fns.turnTimingTitle(t);
    assert.ok(!text.includes('NaN'), text);
    assert.ok(!text.includes('Invalid'), text);
  });

  it('TT10 the part line: "Shared <clock> · <span> into the turn"; after the reply it reads "after the answer"', () => {
    const timing = fns.turnTiming(doneTask())!; // reply 21:06:40
    const asked = timing.askedMs as number;
    const before = fns.partTimingLabel({ at: iso(2026, 11, 7, 21, 5, 30) }, timing) as string;
    assert.equal(before, 'Shared ' + bareStamp(Date.parse(iso(2026, 11, 7, 21, 5, 30)))
      + ' · ' + fns.duration(Date.parse(iso(2026, 11, 7, 21, 5, 30)) - asked) + ' into the turn', before);
    const after = fns.partTimingLabel({ at: iso(2026, 11, 7, 21, 8, 0) }, timing) as string;
    assert.equal(after, 'Shared ' + bareStamp(Date.parse(iso(2026, 11, 7, 21, 8, 0)))
      + ' · ' + fns.duration(Date.parse(iso(2026, 11, 7, 21, 8, 0)) - asked) + ' after the answer', after);
    assert.equal(fns.partTimingLabel({ at: 'garbage' }, timing), null, 'unparsable part stamp -> no line');
    assert.equal(fns.partTimingLabel({ at: iso(2026, 11, 7, 21, 5, 30) }, null), null, 'no timing -> no line');
  });

  it('TT11 a machine turn asks at its trigger time, not the task row\'s created_at', () => {
    const trigger = iso(2026, 11, 7, 21, 2, 10);
    const machine = doneTask({
      system_turn: true,
      created_at: iso(2026, 11, 7, 21, 3, 30), // the task row lands AFTER the trigger
      // turn_requests as the covering path (app.js fold-in) builds them: the
      // trigger request first, then the anchor. The helper reads the EARLIEST
      // member — a special-case of machine turns back to created_at must fail here.
      turn_requests: [{ created_at: trigger }, { created_at: iso(2026, 11, 7, 21, 3, 30) }],
    });
    const timing = fns.turnTiming(machine);
    assert.equal(timing.askedMs, Date.parse(trigger), 'asked = the trigger time, not created_at');
    const label = fns.turnTimingLabel(machine, timing, NOW);
    assert.ok(label.startsWith('Asked ' + bareStamp(Date.parse(trigger)) + ' · '),
      'the line asks at the trigger time: ' + label);
    assert.ok(!label.includes(bareStamp(Date.parse(iso(2026, 11, 7, 21, 3, 30))) + ' · ' + fns.duration(timing.totalMs)),
      'the later task-row stamp must not be the ask: ' + label);
  });

  it('TT12 the title carries the exact seconds (asked/replied stamps + queue/work spans)', () => {
    const timing = fns.turnTiming(doneTask())!;
    assert.ok(timing.askedMs !== null && timing.replyMs !== null && timing.queueMs !== null && timing.workMs !== null);
    const title = fns.turnTimingTitle(timing);
    const secs = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    assert.ok(title.startsWith('asked ' + secs(timing.askedMs)), title);
    assert.ok(title.includes('replied ' + secs(timing.replyMs)), title);
    assert.ok(title.includes('queue ' + fns.duration(timing.queueMs)), title);
    assert.ok(title.includes('work ' + fns.duration(timing.workMs)), title);
  });

  it('TT13 source pins: the render site is the timing line, the work block shares one progress filter', () => {
    assert.ok(APP_SRC.includes("class: 'meta turn-timing'"), 'renderTurnContent must render the .turn-timing line');
    assert.ok(!APP_SRC.includes("class: 'meta reply-time'"), 'the bare reply-time line is replaced, not kept beside it');
    assert.ok(APP_SRC.includes('function turnTiming(') && APP_SRC.includes('function turnTimingLabel(')
      && APP_SRC.includes('function partTimingLabel('), 'the three helpers live in app.js');
    assert.ok(APP_SRC.includes('events.filter(isWorkProgressEvent)'),
      'workBlock must reuse the shared progress filter, not a private copy');
  });

  it('TT14 both stamps on one line share one clock style — a padded 09:04 cannot sneak back (F-O1)', () => {
    const asked = Date.parse(iso(2026, 11, 7, 9, 4, 0)); // before ten: padded vs unpadded differ
    const replied = Date.parse(iso(2026, 11, 7, 9, 6, 0));
    const early = doneTask({
      created_at: iso(2026, 11, 7, 9, 4, 0),
      updated_at: iso(2026, 11, 7, 9, 6, 0),
      events: [
        { kind: 'task.received', ts: iso(2026, 11, 7, 9, 4, 5) },
        { kind: 'task.progress', payload: { step: 'Working on it' }, ts: iso(2026, 11, 7, 9, 4, 30) },
        { kind: 'task.completed', ts: iso(2026, 11, 7, 9, 6, 0) },
      ],
    });
    const timing = fns.turnTiming(early);
    // The fixture must actually discriminate the two hour styles on this
    // locale, or the pin below is inert.
    assert.notEqual(bareStamp(asked), clock(asked),
      'fixture broken: this locale renders hour "numeric" and "2-digit" alike before ten');
    const label = fns.turnTimingLabel(early, timing, NOW);
    assert.equal(label, 'Asked ' + bareStamp(asked) + ' · replied ' + bareStamp(replied)
      + ' · ' + fns.duration(timing.totalMs), 'the whole literal line, unpadded on BOTH stamps: ' + label);
    assert.ok(!/Asked 0/.test(label), 'a padded asked hour cannot sneak back: ' + label);
    assert.ok(!label.includes(clock(replied)), 'a padded replied hour cannot sneak back: ' + label);
  });

  it('TT15 an earlier-day cancelled turn: the whole literal line dates the ASKED stamp (F3)', () => {
    const old = doneTask({
      state: 'cancelled', result_summary: '',
      created_at: iso(2026, 11, 6, 23, 28, 0),
      updated_at: iso(2026, 11, 6, 23, 28, 15),
      events: [
        { kind: 'task.received', ts: iso(2026, 11, 6, 23, 28, 5) },
        { kind: 'task.progress', payload: { step: 'Working on it' }, ts: iso(2026, 11, 6, 23, 28, 8) },
      ],
    });
    const timing = fns.turnTiming(old);
    const label = fns.turnTimingLabel(old, timing, NOW);
    const askedDated = fns.replyTimeLabel(new Date(timing.askedMs).toISOString(), NOW);
    assert.ok(askedDated.includes(','), 'fixture broken: replyTimeLabel produced no dated form: ' + askedDated);
    assert.equal(label, 'Asked ' + askedDated + ' · stopped after ' + fns.duration(timing.totalMs),
      'the asked stamp carries its date, not a bare clock that reads as today: ' + label);
    assert.ok(label.startsWith('Asked '), label);
  });

  it('TT16 source pin: button.turn-timing re-pins the meta size after the font shorthand (F1)', () => {
    const styles = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');
    const rule = /button\.turn-timing\s*\{[^}]*\}/.exec(styles)?.[0] ?? '';
    assert.ok(rule, 'the button.turn-timing tap-target reset rule exists');
    assert.match(rule, /font:\s*inherit;/, 'the tap-target reset keeps the font shorthand');
    assert.match(rule, /font-size:\s*var\(--text-xs\);/,
      'the shorthand must be followed by the meta-size re-pin (the .topbar-btn idiom) or the line renders at answer size');
  });
});
