/**
 * Compact floating recording bar (2026-10-17 cap-bar redesign, shell v146).
 *
 * The operator's requirement: tapping the mic no longer covers the whole page
 * with a full-screen sheet — a small bar docks above the footer, the page
 * behind stays visible and freely scrollable while recording. The capture
 * LIFECYCLE survived the 2026-10-24 unified composer (openComposer → startTake
 * → startCapture → the finalizeCapture exactly-once funnel → staging into
 * composer.parts, stopCapture(discard), MIN_CAPTURE_MS, wake lock, mic-failure
 * triage), so the pins here check the PRESENTATION switch and the lifecycle
 * seams the bar must keep intact.
 *
 * Source-pin idiom (steer-queue-ui / app-steer-default harness): slice the
 * REAL functions out of public/app.js, pin CSS on the real styles.css/sw.js
 * text.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const CSS_SRC = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');
const SW_SRC = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');

/** sliceFn + the async walk-back (steer-queue-ui harness rule 1). */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

/** The body of the `.cap-bar { ... }` declaration block in styles.css. */
function capBarCss(): string {
  const m = /\.cap-bar \{([^}]*)\}/.exec(CSS_SRC);
  assert.ok(m, '.cap-bar declaration block not found in public/styles.css');
  return m[1];
}

describe('capture bar: presentation', () => {
  it('the bar is a fixed floating element, not a full-screen container', () => {
    const css = capBarCss();
    assert.match(css, /position: fixed;/, 'the bar must be position: fixed (docked above the footer)');
    assert.doesNotMatch(css, /inset:\s*0/, 'the bar must not be a full-screen inset:0 container');
    assert.match(css, /z-index:\s*6;/, 'the bar sits at z-index 6 — the .ann-chip convention: above sticky headers (3)/footer (5), below the scrim (10)');
    // The scrim is z-index 10; the bar must stay below it.
    const scrimZ = Number(/\.scrim \{[^}]*z-index:\s*(\d+)/.exec(CSS_SRC)?.[1]);
    const barZ = Number(/z-index:\s*(\d+)/.exec(css)?.[1]);
    assert.ok(scrimZ > barZ, 'the scrim must outrank the bar');
  });

  it('the bar path renders no scrim and no modal sheet furniture', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.doesNotMatch(bar, /\bscrim\b/, 'no scrim element in the bar path — the page stays visible');
    assert.doesNotMatch(bar, /armSheetKeyboard\(/, 'the bar is not modal — no Escape-to-discard/Tab trap keyboard layer');
    assert.doesNotMatch(bar, /role: 'dialog'/, 'the bar is a region, not a modal dialog');
    assert.doesNotMatch(bar, /aria-modal/, 'no aria-modal on a non-modal bar');
    assert.match(bar, /sheetEl = h\('div', \{\s*\n?\s*class: 'cap-bar/, 'the bar lands in sheetEl so closeSheet() tears it down');
  });

  it('the bar path never engages a body scroll lock', () => {
    // No sheet today locks body scroll (the scrim blocked taps visually);
    // the bar redesign must not introduce one — scrolling anywhere, including
    // the conversation being read, must work with the bar on screen.
    assert.doesNotMatch(APP_SRC, /body\.style\.overflow/, 'no body overflow lock anywhere in app.js');
    assert.doesNotMatch(APP_SRC, /document\.body\.style\.(position|height)/, 'no body positioning lock in app.js');
    assert.doesNotMatch(capBarCss(), /touch-action:\s*none/, 'the bar must not confine touch gestures (the .sheet rule did) — page scroll works from the bar too');
    assert.doesNotMatch(sliceFn(APP_SRC, 'openComposer'), /document\.body\.style/, 'the bar builder never touches body styles');
  });

  it('the bar keeps the live ids updateSheetTimer and the nudge write to', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /id: 'sheet-timer'/, "the elapsed timer keeps id 'sheet-timer' (updateSheetTimer's target)");
    assert.match(bar, /id: 'sheet-nudge'/, "the nudge keeps id 'sheet-nudge' (the 25 min / 20 MB swap target)");
    assert.match(bar, /micMark\(/, 'the one mic mark rides the bar in its recording chip');
    assert.match(bar, /composer-chip-voice/, 'the live take chip/recording state is present');
    assert.doesNotMatch(bar, /id: 'sheet-wave'/, 'the waveform is retired from the compact bar (the chip carries the live feedback)');
  });

  it('attachment staging stays reachable and staged files ride the send', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /makeAttachmentStaging\(/, 'the bar still builds the shared attachment staging');
    assert.match(bar, /staging\.openFilePicker\(\)/, 'the attach control opens the existing staging picker');
    assert.match(bar, /sheetEl\.append\(\.\.\.Array\.from\(staging\.row\.children\)\)/,
      'the staged-chips row renders in the bar');
    // The composer send path: staged files ride composer.items into the ONE
    // createTask call (the submit funnel lives inside openComposer now).
    assert.match(bar, /const files = composer\.items\.filter\(\(i\) => i\.kind === 'file'\)\.map\(\(i\) => i\.file\)/,
      'stop-and-send still collects the staged files');
    assert.match(bar, /await createTask\(\{[\s\S]*?files,/,
      'the staged files ride the createTask send');
  });
});

describe('capture bar: lifecycle preserved', () => {
  it('the composer still opens the bar and starts the capture', () => {
    // beginCapture -> openComposer({record:true}): the mic entry points open
    // the ONE composer bar already recording; startTake seeds state.capture
    // and hands the device work to startCapture.
    const gesture = sliceFn(APP_SRC, 'wireCaptureGesture');
    assert.match(gesture, /openComposer\(\{[\s\S]*?record: true/, 'a mic tap opens the composer already recording');
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /if \(o\.record\) startTake\(\)/, 'the composer starts the take on record:true');
    assert.match(bar, /state\.capture = \{[\s\S]*?steer: composer\.steer/, 'startTake seeds the capture with the composer steer');
    assert.match(bar, /startCapture\(\);/, 'startTake hands the device capture to startCapture');
    assert.match(bar, /steer: steerable \? \(o\.steer \|\| replySteerMode\(o\.conv\)\) : undefined/,
      'the steer init stays replySteerMode-derived (never a hardcoded mode literal)');
  });

  it('stop-and-send funnels finalizeCapture → composer send; discard funnels stopCapture(true)', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /stopCapture\(false\)/, 'Stop & send marks intent and lets the recorder stop event finalize');
    assert.match(bar, /composer\.sendAfterStop = true/, 'the send flag rides the finalize funnel (send after stop)');
    assert.match(bar, /stopCapture\(true\)/, 'Discard drops the take through stopCapture(true)');
    const fin = sliceFn(APP_SRC, 'finalizeCapture');
    assert.match(fin, /MIN_CAPTURE_MS/, 'the too-short drop is still enforced');
    assert.match(fin, /composer\.items\.push\(\{ kind: 'voice'/, 'the finalized take stages into the composer parts');
    assert.match(fin, /sendAfter && composerUi\) composerUi\.sendNow\(\)/,
      'the send path still runs the one funnel when send-after-stop was armed');
    const stop = sliceFn(APP_SRC, 'stopCapture');
    assert.match(stop, /cap\.discarded = !!discard;/, 'stopCapture keeps its discard semantics');
    // Shell v306 (mic-did-not-start): the recorder wiring moved verbatim into
    // attachRecorder so the ONE zero-audio retry re-arms the cap through the
    // same code — the funnel assertion follows the wiring.
    assert.match(sliceFn(APP_SRC, 'startCapture'), /attachRecorder\(stream, state\.capture\)/,
      'startCapture arms the take through the shared attachRecorder');
    assert.match(sliceFn(APP_SRC, 'attachRecorder'), /finalizeCapture\(attempt\)/,
      'the recorder stop/error events still funnel finalizeCapture exactly-once');
  });

  it('the stop label comes from recordingStopLabels — no hardcoded mode literal', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /recordingStopLabels\(/, 'the stop label derives from the shared table');
    assert.doesNotMatch(bar, /'Stop and queue'|'Stop and redirect'|'Stop and send'/,
      'no literal stop label may be hardcoded at the bar path');
  });
});

describe('capture bar: stop-guard behavioural', () => {
  /**
   * The REAL stopCapture runs here: the factory returns the sliced function and
   * the test calls it with the argument under test. The clock is a mutable `t`
   * the Date mock returns — set startedAt to t, then advance t by the elapsed
   * time before the call (a fixed offset mock makes elapsed constantly 0).
   */
  function makeStopCapture(opts: { recorder: unknown; startedAt: number; t: number }) {
    const recorder: { stop: () => void } = { stop: () => {} };
    let recorderStopCalled = false;
    recorder.stop = () => { recorderStopCalled = true; };
    const cap: Record<string, unknown> = {
      recorder: opts.recorder === 'pending' ? null : recorder,
      startedAt: opts.startedAt, done: false, discarded: false, userStop: false,
    };
    const state = { capture: cap };
    const composerUi = { setRecordingUi: () => {} };
    let t = opts.t;
    const DateMock = Object.assign(() => t, { now: () => t });
    const factory = new Function('state', 'composerUi', 'clearInterval', 'releaseWakeLock', 'finalizeCapture', 'MIN_CAPTURE_MS', 'Date',
      `${sliceFn(APP_SRC, 'stopCapture')}\nreturn stopCapture;`);
    const stopCapture = factory(state, composerUi, () => {}, () => {}, () => {}, 1000, DateMock) as (d?: boolean) => void;
    return { stopCapture, recorderStopCalled: () => recorderStopCalled, cap, state, advance: (ms: number) => { t += ms; } };
  }

  it('stopCapture() with startedAt 300ms ago does not call recorder.stop or finalize', () => {
    const h = makeStopCapture({ recorder: 'rec', startedAt: 10_000, t: 10_000 });
    h.advance(300);
    h.stopCapture();
    assert.strictEqual(h.recorderStopCalled(), false, 'recorder.stop should not be called');
    assert.strictEqual(h.cap.done, false, 'take should remain live');
    assert.strictEqual(h.cap.discarded, false, 'the keep-stop inside the window is ignored, not a discard');
    assert.strictEqual(h.state.capture, h.cap, 'state.capture should remain unchanged');
  });

  it('stopCapture() with startedAt 2000ms ago does call recorder.stop', () => {
    const h = makeStopCapture({ recorder: 'rec', startedAt: 10_000, t: 10_000 });
    h.advance(2000);
    h.stopCapture();
    assert.strictEqual(h.recorderStopCalled(), true, 'recorder.stop should be called');
  });

  it('stopCapture() with cap.recorder null (pending) does not drop the take', () => {
    const h = makeStopCapture({ recorder: 'pending', startedAt: 10_000, t: 10_000 });
    h.advance(100);
    h.stopCapture();
    assert.strictEqual(h.cap.done, false, 'pending take should not be dropped');
    assert.strictEqual(h.state.capture, h.cap, 'state.capture should remain unchanged');
    assert.strictEqual(h.cap.discarded, false, 'the pending keep-stop is ignored, not a discard');
  });

  it('stopCapture(true) inside the window still drops (discard is honoured)', () => {
    // The discarded path's real effects BEFORE finalize (the recorder's stop
    // event — not fired by the spy — is what sets done/clears state.capture):
    // intent recorded, recorder stopped, take still in state.
    const h = makeStopCapture({ recorder: 'rec', startedAt: 10_000, t: 10_000 });
    h.advance(300);
    h.stopCapture(true);
    assert.strictEqual(h.cap.discarded, true, 'discard should be honoured even inside the window');
    assert.strictEqual(h.cap.userStop, true, 'the discard path marks user intent');
    assert.strictEqual(h.recorderStopCalled(), true, 'the discard path stops the recorder inside the window');
    assert.strictEqual(h.cap.done, false, 'done stays false until the stop-event funnel finalizes');
    assert.strictEqual(h.state.capture, h.cap, 'state.capture is cleared by finalize, not stopCapture');
  });
});

describe('capture bar: mic-did-not-start', () => {
  /**
   * Shell v306: Chrome on macOS can hand back a mic stream that grants, lives
   * ~30 ms and ends with ZERO audio frames — today that path blamed the
   * operator's tap ("Too short"). The contract: ONE automatic retry on the
   * same live cap; if the retry also dies (or is refused, or the composer bar
   * is gone) a plain message plus an automatic diagnostic report — never
   * "Too short". The tests drive the REAL sliced finalizeCapture /
   * micRetryAfterDeath / attachRecorder / micDiagFacts / stopCapture in a
   * stubbed sandbox (controllable clock, controllable getUserMedia, fake
   * MediaRecorder instances recorded per stream).
   */
  const PLAIN_MESSAGE = 'The microphone did not start — nothing was recorded. Fully close and reopen your browser or the app (quit it completely, not just the window) so it rebuilds its audio connection, check the system microphone settings still allow it, and if a Bluetooth headset is the input, switch to the device\'s own microphone; then try again.';

  function makeHarness(opts: { withComposer?: boolean; recorderThrowOn?: 'construct' | 'start' } = {}) {
    const notices: string[] = [];
    const reports: Array<{ facts: Record<string, unknown>; conv: unknown }> = [];
    const failures: string[] = [];
    const recorders: FakeRecorder[] = [];
    let gumCalls = 0;
    let gumNext: Promise<FakeStream> | null = null;

    class FakeRecorder {
      stream: FakeStream;
      mimeType = 'audio/webm';
      listeners: Record<string, Array<(ev?: unknown) => void>> = {};
      starts: Array<number | undefined> = [];
      state = 'inactive'; // Chrome's lifecycle: inactive, recording after start(), inactive after stop()
      constructor(stream: FakeStream) {
        // Shell v313 red/green: the RETRY recorder (index ≥ 1) can throw in the
        // real browser — MediaRecorder ctor NotSupportedError or start()
        // InvalidStateError (plausible on iOS Safari). The seed recorder of a
        // harness run is always healthy.
        if (opts.recorderThrowOn === 'construct' && recorders.length >= 1) {
          const e = new Error('MediaRecorder unsupported');
          e.name = 'NotSupportedError';
          throw e;
        }
        this.stream = stream; recorders.push(this);
      }
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        (this.listeners[type] ??= []).push(fn);
      }
      start(timeslice?: number) {
        if (opts.recorderThrowOn === 'start' && recorders.length >= 2 && this === recorders[1]) {
          const e = new Error('recorder already started');
          e.name = 'InvalidStateError';
          throw e;
        }
        this.starts.push(timeslice); this.state = 'recording';
      }
      stop() {
        // As measured in Chrome 158 (2026-12-07): stop() on an already-stopped recorder
        // neither throws nor fires any event — a silent no-op.
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        for (const fn of this.listeners.stop ?? []) fn();
      }
      emit(type: string, ev?: unknown) { for (const fn of this.listeners[type] ?? []) fn(ev); }
    }

    class FakeTrack {
      listeners: Record<string, Array<() => void>> = {};
      stopped = false;
      addEventListener(type: string, fn: () => void) { (this.listeners[type] ??= []).push(fn); }
      stop() { this.stopped = true; }
      end() { for (const fn of this.listeners.ended ?? []) fn(); }
    }

    class FakeStream {
      tracks = [new FakeTrack()];
      getAudioTracks() { return this.tracks; }
      getTracks() { return this.tracks; }
    }

    /** Size comes from the chunk stubs' `size` fields, never real encoding. */
    class SizeBlob {
      size: number;
      type: string;
      constructor(parts: Array<{ size?: number }> = [], opts?: { type?: string }) {
        this.size = parts.reduce((n, p) => n + ((p && p.size) || 0), 0);
        this.type = (opts && opts.type) || '';
      }
    }

    const state: Record<string, any> = {
      capture: null,
      composer: opts.withComposer === false ? null : { items: [], sendAfterStop: false },
    };
    const composerUi = {
      setRecordingUiCalls: 0,
      sendNowCalls: 0,
      setRecordingUi() { this.setRecordingUiCalls++; },
      sendNow() { this.sendNowCalls++; },
      renderItems() {},
      updateSendState() {},
    };
    let t = 1_000_000;
    const DateMock = Object.assign(() => t, { now: () => t });

    const navigatorStub: Record<string, any> = {
      mediaDevices: {
        getUserMedia(): Promise<FakeStream> {
          gumCalls++;
          if (!gumNext) throw new TypeError('no queued getUserMedia result');
          return gumNext;
        },
        enumerateDevices: async () => [],
      },
    };
    const windowStub = { isSecureContext: true };

    const src = [
      sliceFn(APP_SRC, 'finalizeCapture'),
      sliceFn(APP_SRC, 'micRetryAfterDeath'),
      sliceFn(APP_SRC, 'attachRecorder'),
      sliceFn(APP_SRC, 'micDiagFacts'),
      sliceFn(APP_SRC, 'stopCapture'),
    ].join('\n');
    const factory = new Function(
      'state', 'composerUi', 'showNotice', 'clearInterval', 'setInterval', 'releaseWakeLock',
      'MIN_CAPTURE_MS', 'Date', 'clientLogFailure', 'sendMicDiagReport', 'keepScreenAwake',
      'updateSheetTimer', 'MediaRecorder', 'navigator', 'window', 'Blob', 'SHELL_VERSION',
      `${src}\nreturn { finalizeCapture, micRetryAfterDeath, attachRecorder, stopCapture };`,
    );
    const api = factory(
      state, composerUi,
      (msg: string) => notices.push(msg),
      () => {},
      (() => 42) as unknown as (fn: () => void, ms: number) => number, // never a real interval — no leaked timers
      () => {},
      1000, DateMock,
      (msg: string) => failures.push(msg),
      async (facts: Record<string, unknown>, conv: unknown) => { reports.push({ facts, conv }); },
      () => {},
      () => {},
      FakeRecorder, navigatorStub, windowStub, SizeBlob, 'v306',
    ) as {
      finalizeCapture: (fromAttempt?: number) => void;
      attachRecorder: (stream: FakeStream, cap: Record<string, unknown>) => void;
      stopCapture: (discard?: boolean) => void;
    };

    /** A live take seeded exactly the way startTake + attachRecorder do it. */
    type Cap = Record<string, any> & { stream: FakeStream };
    function seedTake(): Cap {
      state.capture = {
        conv: { conversation_id: 'c1' }, feedback: null, stream: null, recorder: null,
        chunks: [], startedAt: 0, nudged: false, bytes: 0, done: false, userStop: false,
        discarded: false, wakeLock: null, tickTimer: 7,
      };
      api.attachRecorder(new FakeStream(), state.capture);
      return state.capture as Cap;
    }

    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    return {
      api, state, composerUi, notices, reports, failures, recorders,
      FakeStream, FakeRecorder,
      get gumCalls() { return gumCalls; },
      queueGum(result: Promise<FakeStream> | Error) {
        gumNext = result instanceof Error ? Promise.reject(result) : result;
      },
      seedTake, settle,
      advance: (ms: number) => { t += ms; },
    };
  }

  it('a zero-audio death with no operator stop retries the microphone exactly once and keeps the take live', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    const first = h.recorders[0];
    let resolveGum!: (s: InstanceType<typeof h.FakeStream>) => void;
    h.queueGum(new Promise((res) => { resolveGum = res; }));
    h.advance(300);
    cap.stream.tracks[0].end(); // the dead attempt's track ends → recorder stop → finalizeCapture(1)
    assert.equal(h.gumCalls, 1, 'getUserMedia is re-called exactly once');
    assert.equal(h.state.capture, cap, 'the cap stays live while the retry is pending');
    assert.equal(cap.done, false, 'done stays false while the retry is pending');
    assert.ok(!h.notices.some((n) => /Too short/.test(n)), 'no Too short blame while retrying');
    first.emit('error'); // stray duplicate stop/error during the retry window
    assert.equal(h.gumCalls, 1, 'the stray second event during the pending retry is a no-op');
    assert.equal(h.state.capture, cap, 'the stray event did not tear the take down');
    const retryStream = new h.FakeStream();
    resolveGum(retryStream);
    await h.settle();
    const second = h.recorders[1];
    assert.ok(second, 'the retry arms a fresh recorder on the SAME cap');
    assert.deepEqual(second.starts, [1000], 'the retry recorder starts with the 1 s timeslice');
    assert.equal(h.state.capture, cap, 'the SAME cap is reused');
    assert.equal(cap.done, false, 'the take is still live after the retry');
    assert.equal(cap.stream, retryStream, 'the retry stream replaced the dead one');
    assert.equal(cap.bytes, 0, 'bytes reset for the retry attempt');
    assert.equal(cap.micRetried, true, 'the once-per-take retry flag is armed');
    assert.ok(h.notices.some((n) => /started again/.test(n)), 'the notice names the restart');
    assert.ok(!h.notices.some((n) => /did not start/.test(n)), 'no failure message on a retry success');
    assert.equal(h.reports.length, 0, 'no diagnostic report on a retry success');
    assert.equal(h.composerUi.sendNowCalls, 0, 'send-after-stop is NOT consumed on the retry-success path');
    first.emit('stop'); // a stale event from the replaced attempt
    assert.equal(h.state.capture, cap, 'a stale event from the replaced attempt is a no-op');
    assert.ok(!h.notices.some((n) => /did not start/.test(n)), 'the stale event fired no failure path');
  });

  it('a retry that also dies with zero audio finalizes as a failure: plain message + report, no Too short', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    cap.micRetried = true; // the ONE retry already happened
    h.advance(5000); // well past MIN_CAPTURE_MS — elapsed must not resurrect "Too short" or "interrupted"
    cap.stream.tracks[0].end();
    await h.settle();
    const msg = h.notices.find((n) => /did not start/.test(n));
    assert.ok(msg && /reopen/.test(msg), 'the plain message names the browser fix (close and reopen)');
    assert.ok(!h.notices.some((n) => /Too short/.test(n)), 'never Too short, regardless of elapsed');
    assert.ok(!h.notices.some((n) => /came back empty/.test(n)), 'never the empty-take notice either');
    assert.equal(h.reports.length, 1, 'the automatic diagnostic report fired once');
    assert.equal(h.reports[0].facts.error, 'MicDiedZeroAudio');
    assert.equal(h.reports[0].facts.retry1, 'ok', 'the retry ran and died with zero audio');
    assert.equal(h.reports[0].facts.message, 'retry died with zero audio');
    assert.equal(h.reports[0].conv, cap.conv, 'the report rides the take\'s conversation');
    assert.equal(h.state.capture, null, 'the take is torn down');
    assert.equal(h.gumCalls, 0, 'NO second retry');
    assert.ok(h.failures.includes('mic died with zero audio'));
    assert.ok(h.failures.includes('mic retry died with zero audio'));
  });

  it('a refused retry getUserMedia finalizes as a failure without throwing', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    const err = new Error('device busy');
    err.name = 'NotReadableError';
    h.queueGum(err);
    h.advance(300);
    cap.stream.tracks[0].end();
    await h.settle();
    const msg = h.notices.find((n) => /did not start/.test(n));
    assert.ok(msg && /reopen/.test(msg), 'the same plain message');
    assert.equal(h.reports.length, 1);
    assert.equal(h.reports[0].facts.retry1, 'fail:NotReadableError');
    assert.equal(h.reports[0].facts.message, 'retry rejected');
    assert.equal(h.state.capture, null, 'the take is torn down');
    assert.equal(cap.done, true);
    assert.ok(h.failures.includes('mic retry failed NotReadableError'));
    assert.ok(!h.notices.some((n) => /Too short/.test(n)));
  });

  // Shell v313 (WP3c follow-up): the retry's getUserMedia is guarded, but the
  // SUCCESS TAIL was bare — attachRecorder on the freshly granted stream can
  // throw (MediaRecorder ctor NotSupportedError, start() InvalidStateError,
  // plausible on iOS Safari), and bare that would orphan the live granted
  // stream (mic left hot, unhandled rejection) and let a later keep-stop
  // stage the dead attempt's container bytes as a real recording. The
  // contract: stop the new stream's tracks and finalize honestly — the SAME
  // dead-take path as a refused retry.
  it('a retry whose MediaRecorder constructor throws leaves no live track and stages nothing (v313)', async () => {
    const h = makeHarness({ recorderThrowOn: 'construct' });
    const cap = h.seedTake();
    let resolveGum!: (s: InstanceType<typeof h.FakeStream>) => void;
    h.queueGum(new Promise((res) => { resolveGum = res; }));
    h.advance(300);
    cap.stream.tracks[0].end(); // the dead attempt's track ends → the one retry fires
    const retryStream = new h.FakeStream();
    resolveGum(retryStream);
    await h.settle();
    assert.equal(retryStream.tracks[0].stopped, true,
      'the freshly granted stream is stopped — the mic is never left hot');
    assert.equal(h.state.capture, null, 'the take is finalized, not left live without a recorder');
    assert.equal(cap.done, true);
    assert.equal(h.state.composer.items.length, 0, 'nothing staged');
    assert.ok(!h.notices.some((n) => /started again/.test(n)),
      'no success notice — the retry did not succeed');
    const msg = h.notices.find((n) => /did not start/.test(n));
    assert.ok(msg && /reopen/.test(msg), 'the same honest dead-take message as a refused retry');
    assert.equal(h.reports.length, 1, 'the automatic report fired');
    assert.equal(h.reports[0].facts.retry1, 'fail:NotSupportedError', 'the attach failure is the retry verdict');
    assert.equal(h.reports[0].facts.message, 'retry rejected');
    assert.ok(h.failures.some((f) => /mic retry attach failed NotSupportedError/.test(f)),
      'the attach failure is logged');
    assert.ok(!h.notices.some((n) => /Too short/.test(n)));
  });

  it('a retry whose recorder.start() throws takes the same honest dead-take exit (v313)', async () => {
    const h = makeHarness({ recorderThrowOn: 'start' });
    const cap = h.seedTake();
    let resolveGum!: (s: InstanceType<typeof h.FakeStream>) => void;
    h.queueGum(new Promise((res) => { resolveGum = res; }));
    h.advance(300);
    cap.stream.tracks[0].end();
    const retryStream = new h.FakeStream();
    resolveGum(retryStream);
    await h.settle();
    assert.equal(h.recorders.length, 2, 'the retry recorder was constructed');
    assert.equal(retryStream.tracks[0].stopped, true, 'its stream is stopped — no hot mic');
    assert.equal(h.state.capture, null, 'the take is finalized');
    assert.equal(h.state.composer.items.length, 0, 'nothing staged');
    assert.equal(h.reports.length, 1, 'the automatic report fired');
    assert.equal(h.reports[0].facts.retry1, 'fail:InvalidStateError');
    assert.equal(h.reports[0].facts.message, 'retry rejected');
    const msg = h.notices.find((n) => /did not start/.test(n));
    assert.ok(msg && /reopen/.test(msg), 'the honest dead-take message');
    assert.ok(!h.notices.some((n) => /Too short/.test(n)));
  });

  it('an operator short tap (userStop under MIN_CAPTURE_MS, zero audio) still says Too short — no retry, no report', () => {
    const h = makeHarness();
    const cap = h.seedTake();
    h.advance(300);
    cap.userStop = true;
    cap.stream.tracks[0].end();
    assert.ok(h.notices.includes('Too short — nothing was recorded.'), 'the regression-guarded notice is unchanged');
    assert.equal(h.gumCalls, 0, 'an operator stop never triggers the mic retry');
    assert.equal(h.reports.length, 0, 'an operator stop sends no diagnostic report');
    assert.equal(h.state.capture, null);
  });

  it('a discarded take takes no retry and stays silent (regression guard)', () => {
    const h = makeHarness();
    const cap = h.seedTake();
    cap.discarded = true;
    h.advance(2000);
    cap.stream.tracks[0].end();
    assert.equal(h.gumCalls, 0, 'a discard never triggers the mic retry');
    assert.equal(h.reports.length, 0);
    assert.equal(h.notices.length, 0, 'a mature discard is silent');
    assert.equal(h.state.capture, null);
  });

  it('an interrupted take WITH audio keeps the interrupted-notice keep-path, no retry (regression guard)', () => {
    const h = makeHarness();
    const cap = h.seedTake();
    h.recorders[0].emit('dataavailable', { data: { size: 500 } });
    h.advance(5000);
    cap.stream.tracks[0].end();
    assert.ok(h.notices.some((n) => /Recording was interrupted after 0:05/.test(n)),
      'the keep-path notice is unchanged');
    assert.equal(h.gumCalls, 0, 'audio on the take means no mic retry');
    assert.equal(h.reports.length, 0);
    assert.equal(h.state.composer.items.length, 1, 'the take still stages into the composer');
    assert.equal(h.state.composer.items[0].kind, 'voice');
  });

  it('after a retry success a healthy take stages normally — the retry flag does not leak into the normal path', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    let resolveGum!: (s: InstanceType<typeof h.FakeStream>) => void;
    h.queueGum(new Promise((res) => { resolveGum = res; }));
    h.advance(200);
    cap.stream.tracks[0].end(); // first death → retry
    const retryStream = new h.FakeStream();
    resolveGum(retryStream);
    await h.settle();
    assert.equal(h.state.capture, cap, 'precondition: the retry succeeded and the cap is live');
    const second = h.recorders[1];
    second.emit('dataavailable', { data: { size: 900 } }); // a healthy attempt with real audio
    h.advance(4000);
    second.stop(); // → finalizeCapture(2)
    assert.equal(h.gumCalls, 1, 'still exactly one retry for the take');
    assert.equal(h.reports.length, 0, 'a healthy post-retry take sends no report');
    assert.equal(h.state.composer.items.length, 1, 'the take stages into the composer normally');
    assert.equal(h.state.composer.items[0].secs, 4);
    assert.ok(h.notices.some((n) => /Recording was interrupted after 0:04/.test(n)));
    assert.ok(!h.notices.some((n) => /did not start/.test(n)));
  });

  it('an operator keep-stop while a retry is pending ends as "did not start" - plain message and report, nothing staged, nothing resurrected', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    let resolveGum!: (s: InstanceType<typeof h.FakeStream>) => void;
    h.queueGum(new Promise((res) => { resolveGum = res; }));
    h.advance(200);
    cap.stream.tracks[0].end(); // death → retry pending
    assert.equal(h.gumCalls, 1);
    h.advance(2000); // past MIN_CAPTURE_MS since the take started
    h.api.stopCapture(false); // the operator stops; the dead recorder's stop() is a silent no-op, as in Chrome
    assert.equal(h.state.capture, null, 'the take is finalized at once, not left recording forever');
    await h.settle(); // the report goes out once the diagnostic facts are collected
    assert.ok(h.notices.includes(PLAIN_MESSAGE), 'the honest message: the microphone did not start');
    assert.ok(!h.notices.some((n) => /came back empty|interrupted|Too short|started again/.test(n)));
    assert.equal(h.reports.length, 1, 'the report is sent');
    assert.equal(h.reports[0].facts.message, 'operator ended the take while the retry was still waiting');
    assert.equal(h.reports[0].facts.retry1, 'cut short');
    assert.ok(h.failures.includes('mic died with zero audio'), 'the death itself is logged');
    assert.ok(!h.failures.some((f) => /mic retry died/.test(f)), 'no "retry died" entry: the retry never got to answer');
    assert.equal(h.state.composer.items.length, 0, 'the dead recorder\'s data is never staged');
    const retryStream = new h.FakeStream();
    resolveGum(retryStream);
    await h.settle();
    assert.equal(h.recorders.length, 1, 'the abandoned retry never re-arms a recorder');
    assert.equal(h.state.capture, null, 'no take is resurrected after the operator stopped');
  });

  it('an operator discard while a retry is pending drops the take instantly and silently', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    let resolveGum!: (s: InstanceType<typeof h.FakeStream>) => void;
    h.queueGum(new Promise((res) => { resolveGum = res; }));
    h.advance(200);
    cap.stream.tracks[0].end(); // death → retry pending
    h.advance(2000);
    h.api.stopCapture(true); // instant discard — no MIN_CAPTURE_MS gate
    assert.equal(h.state.capture, null, 'the discard finalizes immediately');
    const retryStream = new h.FakeStream();
    resolveGum(retryStream);
    await h.settle();
    assert.equal(h.notices.length, 0, 'the discard is silent');
    assert.equal(h.recorders.length, 1, 'the abandoned retry never re-arms a recorder');
    assert.equal(h.gumCalls, 1);
    assert.equal(h.reports.length, 0);
    assert.ok(!h.notices.some((n) => /did not start/.test(n)));
  });

  it('a zero-audio death with the composer bar already closed skips the retry but shows the plain message', async () => {
    const h = makeHarness({ withComposer: false });
    const cap = h.seedTake();
    h.advance(4000);
    cap.stream.tracks[0].end();
    await h.settle();
    const msg = h.notices.find((n) => /did not start/.test(n));
    assert.ok(msg && /reopen/.test(msg), 'the plain message replaces "Too short" even with no composer to re-enter');
    assert.equal(h.gumCalls, 0, 'no retry — nothing to re-enter');
    assert.equal(h.reports.length, 1, 'the diagnostic report still fires');
    assert.equal(h.reports[0].facts.message, 'retry skipped — the composer was already closed');
    assert.equal(h.state.capture, null);
    assert.ok(!h.notices.some((n) => /Too short/.test(n)));
  });

  // ---- real-browser shape (shell v310) -------------------------------------
  // Chrome 158 on macOS hands back ONE blob of 4–9 KB for a track switched off 20 ms in,
  // delivered ~0.5 s later, then the recorder's stop. The byte count must not hide it.

  it('a take that dies inside the first second but hands back container bytes (what real Chrome does) retries the microphone exactly once', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    const first = h.recorders[0];
    let resolveGum!: (s: InstanceType<typeof h.FakeStream>) => void;
    h.queueGum(new Promise((res) => { resolveGum = res; }));
    h.advance(490); // measured: the dead take finalizes ~0.5 s after it started
    first.emit('dataavailable', { data: { size: 6923 } }); // real Chrome's container data
    first.stop();
    assert.equal(first.state, 'inactive', 'precondition: the dead attempt\'s recorder is stopped');
    assert.equal(h.gumCalls, 1, 'the byte count did not hide the dead microphone');
    assert.equal(h.state.capture, cap, 'the cap stays live while the retry is pending');
    assert.equal(cap.done, false);
    assert.ok(!h.notices.some((n) => /Too short|interrupted/.test(n)), 'never Too short, never "interrupted"');
    assert.ok(h.failures.includes('mic died inside the first second'), 'the death is logged with its real shape');
    assert.equal(h.reports.length, 0, 'no report while the retry is still running');
    const retryStream = new h.FakeStream();
    resolveGum(retryStream);
    await h.settle();
    const second = h.recorders[1];
    assert.ok(second, 'the retry arms a fresh recorder on the SAME cap');
    second.emit('dataavailable', { data: { size: 900 } });
    h.advance(3000);
    second.stop();
    assert.equal(h.state.composer.items.length, 1, 'the healthy retry stages normally');
    assert.equal(h.reports.length, 0);
    assert.ok(!h.notices.some((n) => /did not start/.test(n)));
  });

  it('when that retry dies the same way the plain message and one report fire - never Too short, never "interrupted"', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    cap.micRetried = true; // the ONE retry already happened
    h.advance(490);
    h.recorders[0].emit('dataavailable', { data: { size: 4025 } });
    h.recorders[0].stop();
    await h.settle();
    assert.ok(h.notices.includes(PLAIN_MESSAGE), 'the exact plain message');
    assert.ok(!h.notices.some((n) => /Too short|interrupted|came back empty/.test(n)));
    assert.equal(h.reports.length, 1);
    assert.equal(h.reports[0].facts.error, 'MicDiedZeroAudio');
    assert.equal(h.reports[0].facts.message, 'retry died inside the first second');
    assert.equal(h.reports[0].facts.bytes, 4025, 'the report carries what the recorder handed back');
    assert.equal(h.state.capture, null, 'the take is torn down');
    assert.equal(h.gumCalls, 0, 'NO second retry');
    assert.ok(h.failures.includes('mic died inside the first second'));
    assert.ok(h.failures.includes('mic retry died inside the first second'));
  });

  it('when that retry is refused the same plain message and report fire with the real byte count', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    const err = new Error('device busy');
    err.name = 'NotReadableError';
    h.queueGum(err);
    h.advance(490);
    h.recorders[0].emit('dataavailable', { data: { size: 4025 } });
    h.recorders[0].stop();
    await h.settle();
    assert.ok(h.notices.includes(PLAIN_MESSAGE));
    assert.equal(h.reports.length, 1);
    assert.equal(h.reports[0].facts.message, 'retry rejected');
    assert.equal(h.reports[0].facts.retry1, 'fail:NotReadableError');
    assert.equal(h.reports[0].facts.bytes, 4025);
    assert.equal(h.state.capture, null);
    assert.equal(cap.done, true);
    assert.ok(!h.notices.some((n) => /Too short/.test(n)));
  });

  it('an operator discard while the retry is pending discards at once and stays silent, even with container bytes on the dead take', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    let resolveGum!: (s: InstanceType<typeof h.FakeStream>) => void;
    h.queueGum(new Promise((res) => { resolveGum = res; }));
    h.advance(200);
    h.recorders[0].emit('dataavailable', { data: { size: 6923 } }); // Chrome's dead take: bytes, then stop
    h.recorders[0].stop();
    assert.equal(h.gumCalls, 1, 'precondition: the one retry is pending');
    assert.equal(cap.micRetryPending, true);
    h.advance(2000);
    h.api.stopCapture(true); // ✕ — the dead recorder's stop() is a silent no-op, as in Chrome
    assert.equal(h.state.capture, null, 'the discard finalizes immediately');
    assert.equal(cap.done, true);
    const retryStream = new h.FakeStream();
    resolveGum(retryStream);
    await h.settle();
    assert.equal(h.notices.length, 0, 'nothing is said: no "Too short", no "did not start", no "started again"');
    assert.equal(h.recorders.length, 1, 'the cancelled retry never re-arms a recorder');
    assert.equal(h.gumCalls, 1);
    assert.equal(h.reports.length, 0);
    assert.equal(h.state.composer.items.length, 0);
  });

  it('a take that ends on its own after the first second with audio is still the interrupted keep-path - no retry, no report', () => {
    const h = makeHarness();
    const cap = h.seedTake();
    h.advance(1000); // exactly at MIN_CAPTURE_MS: no longer "did not start"
    h.recorders[0].emit('dataavailable', { data: { size: 5000 } });
    h.recorders[0].stop();
    assert.ok(h.notices.some((n) => /Recording was interrupted after 0:01/.test(n)), 'the keep-path notice');
    assert.equal(h.gumCalls, 0, 'no mic retry');
    assert.equal(h.reports.length, 0, 'no report');
    assert.equal(h.state.composer.items.length, 1, 'the take is kept in the message');
  });

  it('a discard inside the first second is silent (regression guard)', () => {
    const h = makeHarness();
    const cap = h.seedTake();
    cap.discarded = true; // ✕ or Escape, 300 ms into the take
    h.advance(300);
    h.recorders[0].emit('dataavailable', { data: { size: 6923 } });
    h.recorders[0].stop();
    assert.equal(h.notices.length, 0, 'the operator chose to discard: no notice at all, never "Too short"');
    assert.equal(h.gumCalls, 0, 'no mic retry');
    assert.equal(h.reports.length, 0, 'no report');
    assert.equal(h.state.capture, null);
  });

  it('an operator stop inside the first second is still the plain Too short tap (regression guard)', () => {
    const h = makeHarness();
    const cap = h.seedTake();
    h.advance(300);
    cap.userStop = true;
    h.recorders[0].emit('dataavailable', { data: { size: 6923 } });
    h.recorders[0].stop();
    assert.ok(h.notices.includes('Too short — nothing was recorded.'), 'an operator stop is never read as a dead microphone');
    assert.equal(h.gumCalls, 0, 'no mic retry');
    assert.equal(h.reports.length, 0, 'no report');
    assert.equal(h.state.capture, null);
  });

  // ---- shell v311: refusals that answer late ---------------------------------

  it('a retry the browser refuses AFTER the take\'s first second still ends as "did not start" - nothing is kept', async () => {
    const h = makeHarness();
    const cap = h.seedTake();
    const err = new Error('device busy');
    err.name = 'NotReadableError';
    h.queueGum(new Promise((_res, rej) => { setTimeout(() => rej(err), 0); })); // the browser refuses after a while
    h.advance(490);
    h.recorders[0].emit('dataavailable', { data: { size: 4025 } }); // Chrome's dead take: bytes, then stop
    h.recorders[0].stop();
    assert.equal(cap.micRetryPending, true, 'precondition: the one retry is waiting');
    h.advance(1600); // the refusal answers 2.1 s after the take started
    await h.settle();
    assert.ok(h.notices.includes(PLAIN_MESSAGE), 'the plain message, never "interrupted"');
    assert.ok(!h.notices.some((n) => /interrupted|Too short|came back empty/.test(n)));
    assert.equal(h.reports.length, 1);
    assert.equal(h.reports[0].facts.message, 'retry rejected');
    assert.equal(h.reports[0].facts.retry1, 'fail:NotReadableError');
    assert.equal(h.state.composer.items.length, 0, 'the dead take\'s container data is never staged');
    assert.equal(h.state.capture, null);
  });

  it('a late refusal of a retry the operator already discarded never touches the next take', async () => {
    const h = makeHarness();
    const first = h.seedTake();
    let rejectGum!: (e: Error) => void;
    h.queueGum(new Promise((_res, rej) => { rejectGum = rej; }));
    h.advance(200);
    first.stream.tracks[0].end(); // death → the one retry is waiting
    assert.equal(first.micRetryPending, true);
    h.api.stopCapture(true); // the operator discards the stuck take
    assert.equal(h.state.capture, null);
    const second = h.seedTake(); // …and starts a fresh, healthy take
    const liveRecorder = h.recorders[h.recorders.length - 1];
    h.advance(300);
    const err = new Error('device busy');
    err.name = 'NotReadableError';
    rejectGum(err); // the abandoned retry's answer arrives now, while the new take is 300 ms old
    await h.settle();
    assert.equal(h.state.capture, second, 'the new take is untouched');
    assert.equal(second.done, false);
    assert.ok(!second.micRetried, 'no retry was armed on the new take');
    assert.ok(!second.micRetryPending);
    assert.equal(h.gumCalls, 1, 'no third microphone request');
    assert.equal(h.notices.length, 0, 'nothing is said');
    assert.equal(h.reports.length, 0, 'no report');
    liveRecorder.emit('dataavailable', { data: { size: 5000 } });
    h.advance(1500);
    liveRecorder.stop();
    assert.equal(h.state.composer.items.length, 1, 'the new take stages normally when it is stopped');
  });
});

// ---------------------------------------------------------------------------
// Shell v313 (WP3c follow-up): the automatic mic report RENDERS the byte and
// elapsed figures it collects. micDiagFacts has carried bytes + elapsed_ms
// since v310/v311, but sendMicDiagReport's wire text never included them —
// the operator's report never showed the byte figure the fix was built
// around, and every capture-bar test stubbed the sender, so the drop was
// invisible. These tests drive the REAL sendMicDiagReport and assert the
// rendered text it hands createTask.
// ---------------------------------------------------------------------------

function renderHarness(opts: { lastSent?: number | null } = {}) {
  const posts: Array<{ text: string; continuesTaskId?: string }> = [];
  const notices: string[] = [];
  const NOW = 10_000_000;
  const store = new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, v); },
  };
  if (opts.lastSent !== undefined) store.set('micDiagLastSent', String(opts.lastSent));
  const DateMock = Object.assign(() => NOW, { now: () => NOW });
  const navigatorStub = { userAgent: 'VoiceInboxApp/1.0 test' };
  const factory = new Function(
    'localStorage', 'Date', 'getToken', 'navigator', 'createTask', 'showNotice', 'SHELL_VERSION',
    `${sliceFn(APP_SRC, 'sendMicDiagReport')}\nreturn { sendMicDiagReport };`,
  );
  const { sendMicDiagReport } = factory(
    localStorageStub, DateMock, () => 'token',
    navigatorStub,
    async (opts: { text: string; continuesTaskId?: string }) => { posts.push(opts); return { task_id: 'vi-0128908564321' }; },
    (msg: string) => notices.push(msg),
    'v313',
  ) as { sendMicDiagReport: (facts: Record<string, unknown>, conv: unknown) => Promise<void> };
  return { sendMicDiagReport, posts, notices, store };
}

describe('capture bar: the mic report renders the collected figures (v313)', () => {
  it('the zero-audio report text carries the byte count and elapsed ms it collected', async () => {
    const t = renderHarness();
    await t.sendMicDiagReport({
      error: 'MicDiedZeroAudio', message: 'retry died inside the first second',
      secure: true, wrapper: true, devices: [], permission: 'granted',
      retry1: 'ok', retry2: null, elapsed_ms: 312, bytes: 4025, version: 'v313',
    }, { latest_task_id: 'vi-fedcba987654' });
    assert.equal(t.posts.length, 1, 'the report is posted as one task');
    assert.equal(t.posts[0].continuesTaskId, 'vi-fedcba987654', 'it rides the take\'s conversation');
    assert.ok(t.posts[0].text.includes('bytes=4025'),
      'the wire text names the byte figure — the number the v310 fix was built around');
    assert.ok(t.posts[0].text.includes('elapsed_ms=312'), 'the wire text names the elapsed time');
    assert.ok(t.posts[0].text.includes('retry1=ok'), 'the rest of the payload is unchanged');
    assert.ok(t.posts[0].text.includes('shell=v313'));
  });

  it('the getUserMedia-failure report (no bytes/elapsed facts) renders without those fields', async () => {
    const t = renderHarness();
    await t.sendMicDiagReport({
      error: 'NotAllowedError', message: 'denied', secure: true, wrapper: false,
      devices: [{ label: 'Mic' }], permission: 'denied', retry1: null, retry2: null, version: 'v313',
    }, null);
    assert.equal(t.posts.length, 1);
    assert.ok(!t.posts[0].text.includes('bytes='), 'no byte field when the producer never had one');
    assert.ok(!t.posts[0].text.includes('elapsed_ms='), 'no elapsed field when the producer never had one');
    assert.ok(t.posts[0].text.includes('devices=1'));
    assert.ok(t.posts[0].text.includes('permission=denied'));
  });
});

describe('capture bar: the automatic mic report is limited to one an hour', () => {
  const NOW = 10_000_000;
  const facts = {
    error: 'MicDiedZeroAudio', message: 'retry died inside the first second',
    secure: true, wrapper: true, devices: [], permission: 'granted',
    retry1: 'ok', retry2: null, elapsed_ms: 312, bytes: 4025, version: 'v313',
  };

  it('a recent stamp sends nothing and leaves the stamp untouched', async () => {
    const seeded = NOW - 60 * 1000;
    const t = renderHarness({ lastSent: seeded });
    await t.sendMicDiagReport(facts, { latest_task_id: 'vi-fedcba987654' });
    assert.equal(t.posts.length, 0, 'no report inside the hour');
    assert.equal(t.notices.length, 0, 'no "sent" notice inside the hour');
    assert.equal(t.store.get('micDiagLastSent'), String(seeded), 'the throttle never rewrites the stamp');
  });

  it('an old stamp sends exactly one report and stamps the send time', async () => {
    const t = renderHarness({ lastSent: NOW - 3 * 60 * 60 * 1000 });
    await t.sendMicDiagReport(facts, { latest_task_id: 'vi-fedcba987654' });
    assert.equal(t.posts.length, 1, 'one report past the hour');
    assert.ok(t.notices.includes('A microphone report was sent to your inbox.'));
    assert.equal(t.store.get('micDiagLastSent'), String(NOW), 'the send time is stamped');
  });
});

describe('capture bar: shell bump', () => {
  it('app.js SHELL_VERSION and sw.js SHELL_CACHE are the same new version', () => {
    const appV = /const SHELL_VERSION = 'v(\d+)'/.exec(APP_SRC)?.[1];
    const swV = /const SHELL_CACHE = 'voice-inbox-shell-v(\d+)'/.exec(SW_SRC)?.[1];
    assert.ok(appV && swV, 'both version markers must exist');
    assert.equal(appV, swV, 'shell parity between app.js and sw.js');
    // Parity only — no equality-on-frozen-version pin (2026-10-05 convention):
    // waves ride uncommitted predecessors, so a frozen number goes stale the
    // moment the next bump lands. Changelog-history matches below still prove
    // lines accumulate rather than get rewritten.
    assert.match(SW_SRC, /\/\/ v149: phone fixes/, 'the sw changelog names the wave');
    assert.match(SW_SRC, /\/\/ v148: select-and-mark-as-read/, 'the v148 changelog line stays as history');
  });
});
