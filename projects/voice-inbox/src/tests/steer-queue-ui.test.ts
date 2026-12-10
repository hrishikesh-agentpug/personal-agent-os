/**
 * WP-B19 - the PWA steer/queue screens (unified routing brain phase B, spec
 * §5 is the design authority; §2.6 carries every pinned string).
 *
 * REAL functions sliced from public/app.js and run against a fake DOM (the
 * answer-provenance.test.ts idiom: execute the REAL source, never a hand copy)
 * plus source-level pins for the wiring that cannot be reached by slicing.
 *
 * Two harness rules the spec pins (both mutation-proven 2026-09-30, both
 * skipped at your peril - a skipped one kills the sandbox for EVERY case in
 * the file with one opaque message):
 *   1. a sliced `async function` must KEEP its `async ` prefix, or
 *      `new Function` throws "await is only valid in async functions" - the
 *      non-async sliceFn lands ON the `function` keyword and drops it;
 *   2. a slice that is RUN needs every free identifier it touches passed in
 *      as a factory parameter, and every stub the caller SPREADS must return
 *      `[]`, not null (`nodes.push(...originalWordsNodes(task))` is a
 *      TypeError on null).
 *
 * `waitingActions` is passed as the REAL Edit-1 slice, never a sentinel stub:
 * UQ12 asserts no node carries `waiting-acts`, and a sentinel would make that
 * assertion pass even if renderTurnContent wrongly called it.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_JS = join(PKG_ROOT, 'public', 'app.js');
const APP_SRC = readFileSync(APP_JS, 'utf8');
const STYLES_SRC = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');
const SW_SRC = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');
const TASK_STEER_SRC = readFileSync(join(PKG_ROOT, 'scripts', 'task_steer.py'), 'utf8');

/** sliceFn + the async walk-back (harness rule 1). */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

/** Same walk, but bounded by an explicit terminator substring (for slices
 *  whose body must stop BEFORE a later free helper). */
function sliceUntil(s: string, name: string, terminator: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const at = rest.indexOf(terminator);
  assert.ok(at !== -1, `${name}: terminator ${terminator} not found`);
  return rest.slice(0, at);
}

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  children: FakeEl[];
  attrsMap: Map<string, string>;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  addEventListener: (k: string, fn: (e?: unknown) => void) => void;
  handlers: Record<string, ((e?: unknown) => void)[]>;
  click: () => void;
  remove: () => void;
  removed: boolean;
  focus: () => void;
  textContent: string;
}

function makeH() {
  const el = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl => {
    const node: FakeEl = {
      tag,
      attrs: attrs ?? {},
      children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) as FakeEl[],
      attrsMap: new Map(),
      textContent: '',
      setAttribute(k: string, v: string) { node.attrsMap.set(k, String(v)); },
      getAttribute(k: string) { return node.attrsMap.has(k) ? String(node.attrsMap.get(k)) : null; },
      addEventListener(k: string, fn: (e?: unknown) => void) { (node.handlers[k] ??= []).push(fn); },
      click() { for (const fn of node.handlers.click ?? []) fn(); },
      remove() { node.removed = true; },
      removed: false,
      focus() {},
      handlers: {} as Record<string, ((e?: unknown) => void)[]>,
    };
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as (e?: unknown) => void);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    return node;
  };
  return el;
}

/** Every text leaf under a node (or node LIST), in order. */
function textOf(node: unknown): string {
  let out = '';
  const walk = (n: unknown) => {
    if (n === null || n === undefined || n === false) return;
    if (Array.isArray(n)) { for (const c of n) walk(c); return; }
    if (typeof n !== 'object') { out += String(n); return; }
    const kids = (n as FakeEl).children;
    if (!Array.isArray(kids)) { out += String((n as FakeEl).textContent ?? ''); return; }
    for (const c of kids) walk(c);
  };
  walk(node);
  return out;
}

/** Every node in the subtree (or node LIST) whose class attribute contains `cls`. */
function withClass(node: unknown, cls: string, acc: FakeEl[] = []): FakeEl[] {
  if (node === null || node === undefined || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const c of node) withClass(c, cls, acc);
    return acc;
  }
  const el = node as FakeEl;
  const classAttr = String(el.attrs?.class ?? '');
  if (classAttr.split(/\s+/).includes(cls)) acc.push(el);
  for (const c of el.children ?? []) withClass(c, cls, acc);
  return acc;
}

/** The Edit-1 helper block + the constants it needs. */
const HELPER_NAMES = [
  'steerableConversation',
  'workingOnText',
  'runningTaskAgeMs',
  'sendButtonLabel',
  'recordingStopLabels',
  'steerControls',
  'isWaitingTask',
  'isSteerMarkerEvent',
  'steerOutcomeNotice',
  'queuedCountLabel',
  'checkSteerOutcomes',
  'waitingActions',
] as const;

const STEER_WAITING_LABEL = /const STEER_WAITING_LABEL = '([^']*)'/.exec(APP_SRC)?.[1];
const STEER_NOTICE_QUEUED_INSTEAD = /const STEER_NOTICE_QUEUED_INSTEAD = '([^']*)'/.exec(APP_SRC)?.[1];
/** Audit §4c-1: the redirect-confirm age threshold, parsed so the sandbox sees
 *  the shipped value. */
const STEER_REDIRECT_CONFIRM_MIN_MS_SRC = /const STEER_REDIRECT_CONFIRM_MIN_MS = ([^;]+);/.exec(APP_SRC)?.[1];
/** S3: the app's DELAYED_WINDOW_MS literal, injected into the sandbox so the
 *  slices exercise the shipped value (the const pin below asserts 900000).
 *  The CANFAIL flag values are parsed the same way — flipping the flag in
 *  app.js must propagate into the sandbox or the can-fail proof is inert. */
const DELAYED_WINDOW_MS_SRC = /const DELAYED_WINDOW_MS = ([^;]+);/.exec(APP_SRC)?.[1];
const CANFAIL_CARD_SRC = /const CANFAIL_S3_SCHEDULED_CARD_NEUTER = (true|false)/.exec(APP_SRC)?.[1];
const CANFAIL_DELAYED_SRC = /const CANFAIL_S3_DELAYED_BRANCH_NEUTER = (true|false)/.exec(APP_SRC)?.[1];

/** Compiles the Edit-1 helpers (only the given names) against makeH + stubs.
 *  `pendingSteers` is declared here ONLY when a requested slice needs it —
 *  `checkSteerOutcomes` references the Map, so passing the declaration twice
 *  is a redeclaration SyntaxError inside the sandbox. Same for the S3 consts:
 *  declared unconditionally so slices that reference DELAYED_WINDOW_MS /
 *  CANFAIL_S3_* at call time always see them.
 *  Audit §4c-1 additions: `steerControls` now always calls `runningTaskAgeMs`
 *  (status-line age suffix) and may call `openRedirectConfirmSheet`
 *  (interrupt pick over the threshold), so those slices auto-follow — the
 *  sheet's own collaborators (closeSheet + the sheet keyboard pair) ride too.
 *  `__els()` exposes the sandbox's sheetEl/scrimEl for sheet assertions. */
const DOC_STUB = {
  activeElement: null as unknown,
  body: { append: (..._kids: unknown[]) => {} },
  addEventListener: (..._a: unknown[]) => {},
  removeEventListener: (..._a: unknown[]) => {},
};

function helpers(names: readonly string[] = HELPER_NAMES) {
  const needsPending = names.includes('checkSteerOutcomes');
  const needsOpen = names.includes('openRedirectConfirmSheet');
  const needsSheet = needsOpen || names.includes('steerControls');
  const auto: string[] = [];
  if (names.includes('steerControls') || needsOpen) {
    for (const n of ['runningTaskAgeMs', 'isSteerMarkerEvent']) if (!names.includes(n)) auto.push(n);
  }
  if (needsSheet) {
    for (const n of ['closeSheet', 'onSheetKeyDown', 'armSheetKeyboard', 'openRedirectConfirmSheet']) {
      if (!names.includes(n)) auto.push(n);
    }
  }
  const decls = names.map((n) => sliceFn(APP_SRC, n)).join('\n');
  const extraDecls = auto.map((n) => sliceFn(APP_SRC, n)).join('\n');
  const track = needsPending ? sliceFn(APP_SRC, 'trackSteer') : '';
  const factory = new Function(
    'h', 'turnText', 'turnRequestLabel', 'showNotice', 'startWaitingNow', 'cancelWaiting',
    'STEER_WAITING_LABEL', 'STEER_NOTICE_QUEUED_INSTEAD', 'document', 'state', 'stopCapture',
    `const DELAYED_WINDOW_MS = ${DELAYED_WINDOW_MS_SRC ?? 'NaN'};\n` +
    `const CANFAIL_S3_SCHEDULED_CARD_NEUTER = ${CANFAIL_CARD_SRC ?? 'false'};\n` +
    `const CANFAIL_S3_DELAYED_BRANCH_NEUTER = ${CANFAIL_DELAYED_SRC ?? 'false'};\n` +
    `const STEER_REDIRECT_CONFIRM_MIN_MS = ${STEER_REDIRECT_CONFIRM_MIN_MS_SRC ?? 'NaN'};\n` +
    (needsPending ? 'const pendingSteers = new Map();\n' : '') +
    'let sheetEl = null; let scrimEl = null; let sheetTrigger = null; let sheetKeyHandler = null; let composerUi = null; let preservedComposerEl = null;\n' +
    `${decls}\n${extraDecls}\n${track}\n; return { ${names.join(', ')}, __els: () => ({ sheetEl, scrimEl }) };`
  );
  const api = factory(
    makeH(),
    (t: { request_text?: string; transcript?: string }) => String(t?.request_text ?? t?.transcript ?? ''),
    // WP-L (2026-11-06): workingOnText routes through turnRequestLabel; the
    // stub mirrors the old turnText so the U1 fixtures stay operator turns.
    (t: { request_text?: string; transcript?: string; system_turn?: boolean }) =>
      (t && t.system_turn ? 'Automatic follow-up' : String(t?.request_text ?? t?.transcript ?? '')),
    () => {},
    async () => {},
    async () => {},
    STEER_WAITING_LABEL ?? '',
    STEER_NOTICE_QUEUED_INSTEAD ?? '',
    DOC_STUB,
    { composer: null, capture: null },
    () => {},
  ) as Record<string, AnyFn>;
  return api;
}

type AnyFn = (...args: never[]) => unknown;

describe('WP-B19 - conversation steer/queue screens (phase B spec §5)', () => {
  // ---------------------------------------------------------------- UQ1
  it('UQ1: steerableConversation accepts running/routed/received/transcribing and refuses awaiting_input, done and null', () => {
    const { steerableConversation } = helpers(['steerableConversation']);
    const f = steerableConversation as (c: unknown) => boolean;
    for (const state of ['running', 'routed', 'received', 'transcribing']) {
      assert.equal(f({ state }), true, state + ' must be steerable');
    }
    for (const state of ['awaiting_input', 'done', 'failed', 'cancelled', 'transcribe_failed']) {
      assert.equal(f({ state }), false, state + ' must not be steerable');
    }
    assert.equal(f(null), false);
    assert.equal(f(undefined), false);
  });

  // ---------------------------------------------------------------- UQ2
  it('UQ2: steerControls renders the U1 status line and a working two-option radiogroup', () => {
    const { steerControls } = helpers(['steerControls', 'workingOnText']);
    const seen: string[] = [];
    const choice = { mode: 'interrupt' };
    const conv = { state: 'running', tasks: [{ state: 'running', request_text: 'fix the gate' }] };
    const strip = (steerControls as (...a: unknown[]) => FakeEl)(
      conv, choice, (m: string) => { seen.push(String(m)); }
    );
    const status = withClass(strip, 'steer-status')[0];
    assert.ok(status, 'the strip must carry a .steer-status line');
    assert.equal(textOf(status), 'Working on: fix the gate');
    const group = withClass(strip, 'seg')[0];
    assert.ok(group, 'the strip must carry the .seg control');
    assert.equal(group.attrs['aria-label'], 'When should your message run?');
    assert.equal(group.attrs.role, 'radiogroup');
    const opts = withClass(strip, 'seg-opt');
    assert.equal(opts.length, 2, 'exactly two options');
    assert.equal(opts[0].attrs.role, 'radio');
    assert.equal(opts[0].getAttribute('aria-checked'), 'true', 'Redirect is preselected');
    assert.equal(textOf(withClass(opts[0], 'seg-label')[0]), 'Redirect now');
    assert.equal(textOf(withClass(opts[0], 'seg-hint')[0]), 'stops the current work and starts yours immediately');
    assert.equal(opts[1].getAttribute('aria-checked'), 'false');
    assert.equal(textOf(withClass(opts[1], 'seg-label')[0]), 'After current finishes');
    assert.equal(textOf(withClass(opts[1], 'seg-hint')[0]), "starts the moment it's done");
    // Tapping option 2 flips BOTH aria-checked values and notifies the caller.
    opts[1].click();
    assert.equal(opts[0].getAttribute('aria-checked'), 'false', 'option 1 must uncheck');
    assert.equal(opts[1].getAttribute('aria-checked'), 'true', 'option 2 must check');
    assert.deepEqual(seen, ['queue']);
    assert.equal(choice.mode, 'queue', 'the choice holder is mutated in place');
  });

  // ---------------------------------------------------------------- UQ2b
  it('UQ2b: the strip preselects "After current finishes" when the default (queue) mode is handed in (WP-4)', () => {
    // The component-level mirror of UQ2's explicit-interrupt pin: since WP-4
    // the app DEFAULT is 'queue' (replySteerMode), so the sheet opens with
    // "After current finishes" preselected and Redirect stays one tap away.
    // steerControls follows choice.mode mechanically, so this pin holds both
    // pre- and post-flip; the flip's own can-fail witness is app-steer-default.
    const { steerControls } = helpers(['steerControls', 'workingOnText']);
    const choice = { mode: 'queue' };
    const conv = { state: 'running', tasks: [{ state: 'running', request_text: 'fix the gate' }] };
    const strip = (steerControls as (...a: unknown[]) => FakeEl)(conv, choice, () => {});
    const opts = withClass(strip, 'seg-opt');
    assert.equal(opts.length, 2, 'exactly two options');
    assert.equal(opts[0].getAttribute('aria-checked'), 'false', 'Redirect is NOT preselected by default');
    assert.equal(opts[1].getAttribute('aria-checked'), 'true', 'After current finishes is preselected by default');
  });

  // ---------------------------------------------------------------- UQ3
  it('UQ3: sendButtonLabel and recordingStopLabels carry U6-U11 and today\'s unsteered labels', () => {
    const { sendButtonLabel, recordingStopLabels } = helpers(['sendButtonLabel', 'recordingStopLabels']);
    const lbl = sendButtonLabel as (m: string) => string;
    assert.equal(lbl('queue'), 'Send & queue');
    assert.equal(lbl('interrupt'), 'Send & redirect');
    // 2026-10-19 (routing-brain-owns-dispatch): 'auto' = the brain decides —
    // the sheet button is plain Send until the operator picks a mode.
    assert.equal(lbl('auto'), 'Send');
    const stop = recordingStopLabels as (m?: string) => { stop: string; nudge: string };
    assert.deepEqual(stop('queue'), { stop: 'Stop and queue', nudge: 'Tap to stop and queue' });
    assert.deepEqual(stop('interrupt'), { stop: 'Stop and redirect', nudge: 'Tap to stop and redirect' });
    assert.deepEqual(stop('auto'), { stop: 'Stop and send', nudge: 'Tap to stop and send' }, "'auto' rides the default arm");
    assert.deepEqual(stop(undefined), { stop: 'Stop and send', nudge: 'Tap to stop and send' });
    assert.deepEqual(stop(), { stop: 'Stop and send', nudge: 'Tap to stop and send' });
  });

  // ---------------------------------------------------------------- UQ4
  it('UQ4: isWaitingTask follows the §2.3 WAITING rule (state AND newest marker)', () => {
    const { isWaitingTask } = helpers(['isWaitingTask', 'isSteerMarkerEvent']);
    const f = isWaitingTask as (t: unknown) => boolean;
    const prog = (payload: Record<string, unknown>) => ({ kind: 'task.progress', payload });
    assert.equal(f({ state: 'routed', events: [prog({ steer_outcome: 'queued' })] }), true);
    assert.equal(f({ state: 'received', events: [prog({ steer_outcome: 'queued-instead' })] }), true);
    assert.equal(
      f({ state: 'routed', events: [prog({ steer_outcome: 'queued' }), prog({ landed: true })] }),
      false,
      'a newer landed marker means the message already started'
    );
    assert.equal(
      f({ state: 'routed', events: [prog({ landed: true }), prog({ steer_outcome: 'queued' })] }),
      true,
      'the NEWEST marker decides, not the first'
    );
    assert.equal(f({ state: 'running', events: [prog({ steer_outcome: 'queued' })] }), false);
    assert.equal(f({ state: 'done', events: [prog({ steer_outcome: 'queued' })] }), false);
    assert.equal(f({ state: 'routed', events: [] }), false);
    assert.equal(f({ state: 'routed' }), false);
    assert.equal(f(null), false);
    // A plain work step is never a marker.
    assert.equal(f({ state: 'routed', events: [{ kind: 'task.progress', payload: { summary: 'building' } }] }), false);
  });

  // ---------------------------------------------------------------- UQ5
  it('UQ5: the two shared strings are twin-pinned to task_steer.py (U12 = V7, U16 = V8)', () => {
    assert.ok(STEER_WAITING_LABEL, 'STEER_WAITING_LABEL absent from public/app.js');
    assert.ok(STEER_NOTICE_QUEUED_INSTEAD, 'STEER_NOTICE_QUEUED_INSTEAD absent from public/app.js');
    const pySummary = (outcome: string): string => {
      const re = new RegExp('"' + outcome + '":\\s*"((?:[^"\\\\]|\\\\.)*)"');
      const m = re.exec(TASK_STEER_SRC);
      assert.ok(m, outcome + ' missing from scripts/task_steer.py STEER_OUTCOME_SUMMARIES');
      return (m[1] as string).replace(/\\"/g, '"');
    };
    assert.equal(STEER_WAITING_LABEL, pySummary('queued'), 'U12 must equal the python V7 summary');
    assert.equal(STEER_NOTICE_QUEUED_INSTEAD, pySummary('queued-instead'), 'U16 must equal the python V8 summary');
    const { steerOutcomeNotice } = helpers(['steerOutcomeNotice']);
    const notice = steerOutcomeNotice as (o: string) => string | null;
    assert.equal(notice('queued-instead'), STEER_NOTICE_QUEUED_INSTEAD, 'queued-instead announces honestly');
    assert.equal(notice('queued'), null, 'a plain queue is already visible on the card, so it says nothing');
    assert.equal(notice('redirected'), null);
    assert.equal(notice('started'), null);
  });

  // ---------------------------------------------------------------- UQ6
  it('UQ6: the three "Sent - interrupting the current run." notices are gone (U17 everywhere)', () => {
    assert.equal(
      (APP_SRC.match(/Sent — interrupting the current run\./g) ?? []).length,
      0,
      'the pre-steer lie must not survive anywhere in public/app.js'
    );
    const sent = (APP_SRC.match(/showNotice\('Sent\.'\)/g) ?? []).length;
    assert.ok(sent >= 3, 'every send path must say the plain U17 notice (saw ' + sent + ')');
  });

  // ---------------------------------------------------------------- UQ7
  it('UQ7: the sheet/turn wiring is present in the real source', () => {
    // The 2026-10-24 unified composer (openTextSheet + openSheet → openComposer):
    // the cycle chip is the steer control on a steerable reply, the send keeps
    // the operator pick over the send-time default, and the primary label still
    // derives from the SHARED label table while a take is live.
    const text = sliceFn(APP_SRC, 'openComposer');
    assert.match(text, /steerChip = composerSteerChip\(composer/, 'openComposer must render the steer chip');
    assert.match(text, /steer = composer\.steerPicked \? composer\.steer : replySteerMode\(live\)/,
      'openComposer must send the chosen mode');
    assert.match(text, /recordingStopLabels\(/, 'the composer bar derives its stop label from the shared default');
    assert.doesNotMatch(text, /steerControls\(/, 'the compact bar keeps the strip retired — the cycle chip is the control');
    // waitingActions gained the conv param in b134088 (2026-10-28) — the call
    // is `waitingActions(task, conv)` (app.js, renderTurnContent).
    assert.match(sliceFn(APP_SRC, 'renderTurnContent'), /waitingActions\(task, conv\)/, 'a waiting turn must offer its actions');
    assert.match(sliceFn(APP_SRC, 'openRowActionsSheet'), /'Redirect'/, 'the row sheet must offer Redirect');
    const refresh = sliceFn(APP_SRC, 'refreshConversation');
    assert.ok(refresh.startsWith('async function refreshConversation('), 'the async slice must keep its prefix (harness rule 1)');
    assert.match(refresh, /checkSteerOutcomes\(conv\)/, 'refreshConversation must check steer outcomes');
  });

  // ---------------------------------------------------------------- UQ8
  it('UQ8: the provenance details carry the U19 low-confidence row', () => {
    // The SAME idiom answer-provenance.test.ts uses, against the REAL
    // answerProvenanceRow: a low-confidence placement gets one plain row in
    // the EXPANDED details only.
    const slice = sliceFn(APP_SRC, 'answerProvenanceRow');
    // Include SUFFIX_EFFORT_CLIS and splitModelEffort (WP-B 2026-11-08)
    const splitStart = APP_SRC.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
    const splitEnd = APP_SRC.indexOf('\nfunction ', APP_SRC.indexOf('function splitModelEffort(') + 1);
    const splitSlice = splitEnd > splitStart ? APP_SRC.slice(splitStart, splitEnd) : '';
    // Extract workerModelShown without the constants that follow it
    const wmStart = APP_SRC.indexOf('function workerModelShown(');
    const wmEnd = APP_SRC.indexOf('const SUFFIX_EFFORT_CLIS = new Set');
    const workerModelSlice = APP_SRC.slice(wmStart, wmEnd);
    const plainWorkerSlice = sliceFn(APP_SRC, 'plainWorkerLabel');
    const modelDisplaySlice = sliceFn(APP_SRC, 'modelDisplay');
    const prettifySlice = sliceFn(APP_SRC, 'prettifyModelName');
    const factory = new Function(
      'h', 'strokeIcon',
      `${plainWorkerSlice}\n${workerModelSlice}\n${splitSlice}\n${modelDisplaySlice}\n${prettifySlice}\n${slice}\n; return { answerProvenanceRow };`
    );
    const row = (factory(makeH(), () => ({ tag: 'svg' })) as {
      answerProvenanceRow: (t: unknown) => FakeEl | null;
    }).answerProvenanceRow({
      worker_cli: 'wb', task_id: 'vi-0123456789ab', router_confidence: 'low',
    });
    assert.ok(row, 'a worker-cli task keeps its provenance row');
    const details = withClass(row, 'answer-provenance-details')[0];
    assert.ok(details, 'the details block must exist');
    const text = textOf(details);
    assert.ok(text.includes('Confidence: '), 'the U19 label must be Confidence');
    assert.ok(text.includes('low — a best guess'), 'the U19 value must read in plain language');
    // A confident placement adds no such row.
    const confident = (factory(makeH(), () => ({ tag: 'svg' })) as {
      answerProvenanceRow: (t: unknown) => FakeEl | null;
    }).answerProvenanceRow({ worker_cli: 'wb', task_id: 'vi-0123456789ab', router_confidence: 'high' });
    assert.ok(!textOf(confident).includes('Confidence'), 'a high-confidence placement says nothing about confidence');
  });

  // ---------------------------------------------------------------- UQ10
  it('UQ10: the shell bump is on BOTH files and the sw log line names the feature (UI-7)', () => {
    const cache = /const SHELL_CACHE = 'voice-inbox-shell-v(\d+)'/.exec(SW_SRC)?.[1];
    assert.ok(cache, 'SHELL_CACHE not found in public/sw.js');
    const appVersion = /const SHELL_VERSION = 'v(\d+)'/.exec(APP_SRC)?.[1];
    assert.equal(appVersion, cache, 'SHELL_VERSION must equal SHELL_CACHE');
    const logged = [...SW_SRC.matchAll(/^\/\/ v(\d+):/gm)].map((m) => Number(m[1]));
    assert.ok(logged.length > 0, 'sw.js must carry its // v<N>: log');
    assert.equal(Math.max(...logged), Number(cache), 'SHELL_CACHE must be the largest logged version');
    const steerLine = /^\/\/ v(\d+):[^\n]*steer\/queue.*$/m.exec(SW_SRC);
    assert.ok(steerLine, 'the sw log must describe the steer/queue feature');
    assert.ok(Number(steerLine[1]) <= Number(cache), 'the steer/queue log line cannot name a version newer than the cache');
  });

  // ---------------------------------------------------------------- UQ11
  it('UQ11: styles.css carries the segmented control and the strip (tokens only)', () => {
    assert.match(STYLES_SRC, /\.steer-strip\s*\{/);
    assert.match(STYLES_SRC, /\.seg-opt\[aria-checked="true"\]\s*\{/);
    assert.match(STYLES_SRC, /\.waiting-count\s*\{/);
    assert.match(STYLES_SRC, /\.waiting-label\s*\{/);
    // Touch target + phone stacking.
    assert.match(STYLES_SRC, /\.seg-opt\s*\{[^}]*min-height:\s*44px/);
    assert.match(STYLES_SRC, /@media \(max-width: 680px\)\s*\{\s*\.seg \{ grid-template-columns: 1fr; \}/);
  });

  // ---------------------------------------------------------------- UQ12
  it('UQ12: the promoted card keeps TODAY\'s cancel presentation - no waiting-acts, no new collapse style (Q6)', () => {
    const renderTurn = sliceFn(APP_SRC, 'renderTurnContent');
    // UQ12 is the Q6 GUARD: it passes on the pre-B19 tree and must keep
    // passing. The phase-B slices are therefore conditional - when they exist
    // they are the REAL ones (never sentinels: a sentinel waitingActions would
    // make the waiting-acts assertion pass even if renderTurnContent wrongly
    // called it); when they do not exist yet nothing can reach them by name,
    // so the guard is unchanged.
    const parts = [renderTurn];
    if (APP_SRC.includes('function isSteerMarkerEvent(')) parts.push(sliceFn(APP_SRC, 'isSteerMarkerEvent'));
    if (APP_SRC.includes('function isWaitingTask(')) parts.push(sliceFn(APP_SRC, 'isWaitingTask'));
    if (APP_SRC.includes('function waitingActions(')) parts.push(sliceFn(APP_SRC, 'waitingActions'));
    // harness rule 2: every free identifier the slices touch, in order.
    const names = [
      'h', 'sourceMark', 'turnText', 'turnRequestLabel', 'messageFeedbackButton', 'wireFeedbackGestures',
      'originalWordsNodes', 'audioPlayer', 'attachmentsRow', 'workBlock', 'answerRegionParts',
      'answerRoutingLine', 'answerProvenanceRow', 'newestFailureReason', 'settledSignInRow',
      'suggestedItemLabels', 'isTerminal', 'followUpRow', 'copyAnswerButton', 'widgetTurn',
      'isWaitingTask', 'waitingActions', 'clockTime', 'keyboardIcon', 'micMark', 'startReplyCapture',
      'openComposer', 'sendSuggestedReply', 'replySteerMode', 'suppressClickOnce', 'openFeedbackSheet',
      'STEER_WAITING_LABEL', 'startWaitingNow', 'cancelWaiting',
      // The 2026-10-17 annotate wave (WP3) wires the answer container inside
      // renderTurnContent (`wireAnswerAnnotations(task, conv, assistant)` then
      // `applyAnswerMarks(task, assistant)` under `if (answerParts.length)`) —
      // harness rule 2: every free identifier the slice touches. Unreachable
      // here (answerRegionParts answers []), stubbed like the pre-B19 pair.
      'wireAnswerAnnotations', 'applyAnswerMarks',
      // Async-work visibility (2026-10-28; retired as a renderTurnContent
      // collaborator when the per-turn chip went with the orchestration turn
      // — the label remains app.js's listing-chip constant, so the param
      // stays harmlessly). Harness rule 2 lists every free identifier the
      // slice touches.
      'ORCHESTRATION_TURN_LABEL',
      // Turn timing (2026-12-06): renderTurnContent consults the timing
      // readout at the answer seam. Not what UQ12 pins, so a null readout is
      // the faithful stub here (the cancelled fixture has no parsable stamps
      // anyway — the real helpers would also yield no line).
      'turnTiming', 'turnTimingLineNode',
    ];
    const values: unknown[] = [
      makeH(),
      () => ({ tag: 'svg' }),                 // sourceMark
      (t: { request_text?: string }) => String(t?.request_text ?? ''), // turnText
      // WP-L (2026-11-06): the trigger-or-fallback helper is a new free
      // identifier of the renderTurnContent slice (harness rule 2). Its label
      // content is not what UQ12 pins, so the stub mirrors turnText's.
      (t: { request_text?: string, system_turn?: boolean }) =>
        (t && t.system_turn ? 'Automatic follow-up' : String(t?.request_text ?? '')), // turnRequestLabel
      () => ({ tag: 'button' }),              // messageFeedbackButton
      () => {},                               // wireFeedbackGestures
      () => [],                               // originalWordsNodes -> MUST be []
      () => ({ tag: 'audio' }),               // audioPlayer
      () => ({ tag: 'div' }),                 // attachmentsRow
      () => null,                             // workBlock
      () => [],                               // answerRegionParts -> MUST be []
      () => null,                             // answerRoutingLine
      () => null,                             // answerProvenanceRow
      () => '',                               // newestFailureReason
      () => ({ tag: 'div' }),                 // settledSignInRow
      () => [],                               // suggestedItemLabels -> MUST be []
      () => false,                            // isTerminal
      () => null,                             // followUpRow
      () => ({ tag: 'button' }),              // copyAnswerButton
      () => ({ tag: 'div' }),                 // widgetTurn
      // pre-B19 stand-ins; both slices below override these by name when real.
      () => false,                            // isWaitingTask
      () => null,                             // waitingActions
      () => '0:00',                           // clockTime
      () => ({ tag: 'svg' }),                 // keyboardIcon
      () => ({ tag: 'svg' }),                 // micMark
      () => {},                               // startReplyCapture
      () => {},                               // openComposer
      () => {},                               // sendSuggestedReply
      () => undefined,                        // replySteerMode
      false,                                  // suppressClickOnce
      () => {},                               // openFeedbackSheet
      'Waiting for the current task — next up', // STEER_WAITING_LABEL
      async () => {},                         // startWaitingNow
      async () => {},                         // cancelWaiting
      () => {},                               // wireAnswerAnnotations (no answer parts)
      () => {},                               // applyAnswerMarks (no answer parts)
      'Working in the background',            // ORCHESTRATION_TURN_LABEL (no orchestration fixture)
      () => null,                             // turnTiming (no parsable stamps in this fixture)
      () => null,                             // turnTimingLineNode -> no timing line
    ];
    assert.equal(names.length, values.length, 'factory names and values must pair');
    const api = new Function(...names, parts.join('\n') + '\n; return { renderTurnContent };')(
      ...values
    ) as { renderTurnContent: (t: unknown, c: unknown, a: unknown, o?: unknown) => FakeEl[] };

    // The card AFTER "Start now instead": cancelled, carrying the queued marker.
    const promoted = {
      state: 'cancelled', source: 'text', request_text: 'and the roses?',
      events: [{ kind: 'task.progress', payload: { steer_outcome: 'queued' } }],
    };
    const nodes = api.renderTurnContent(promoted, { state: 'running', latest_task_id: 'vi-0123456789ab' }, null);
    assert.equal(withClass(nodes, 'turn-said').length, 1, "today's cancel presentation keeps the request bubble");
    assert.equal(withClass(nodes, 'waiting-acts').length, 0, 'a cancelled card is not a waiting card');
    assert.ok(!textOf(nodes).includes('Waiting for the current task'), 'no waiting label on a cancelled card');
    assert.ok(!textOf(nodes).includes('Redirect now'), 'no waiting actions on a cancelled card');

    // And the guard on the stylesheet: no new collapse style for a promoted card.
    assert.ok(!/promot/i.test(STYLES_SRC), 'styles.css must not key any rule on a promoted card');
    assert.ok(!/cancel-fold/i.test(STYLES_SRC), 'styles.css must not key any rule on a cancel fold');
  });

  // ---------------------------------------------------------------- UQ13
  it('UQ13: conversationTurns keeps a WAITING card out of the recap (UI-5 carve-out)', () => {
    const slice = sliceFn(APP_SRC, 'conversationTurns');
    const isWaiting = (t: { state?: string; task_id?: string }): boolean =>
      (t.state === 'received' || t.state === 'routed') && Boolean((t as { queued?: boolean }).queued);
    const factory = new Function(
      'isWaitingTask', 'newestAnsweredRequest', 'turnHasAnswer', 'earlierRecapSection', 'renderTurnContent', 'isPendingFollowup',
      slice + '\n; return { conversationTurns };'
    );
    const recapped: string[] = [];
    const rendered: string[] = [];
    const api = factory(
      isWaiting,
      () => null,
      (t: { hasAnswer?: boolean }) => Boolean(t.hasAnswer),
      (tasks: { task_id: string }[]) => {
        recapped.push(...tasks.map((t) => t.task_id));
        return { recap: true, ids: tasks.map((t) => t.task_id) };
      },
      (t: { task_id: string }) => { rendered.push(t.task_id); return [{ turn: t.task_id }]; },
      () => false, // follow-ups v2: no pending follow-up in these fixtures
    ) as { conversationTurns: (c: unknown) => unknown[] };

    // R running, P received (no answer), W routed + queued marker. W is WAITING.
    const conv = {
      state: 'running', conversation_id: 'vi-0123456789ab',
      tasks: [
        { task_id: 'R', state: 'running', hasAnswer: false },
        { task_id: 'P', state: 'received', hasAnswer: false },
        { task_id: 'W', state: 'routed', queued: true },
      ],
    };
    const nodes = api.conversationTurns(conv);
    // The returned list ends with W's own turn node.
    assert.ok(Array.isArray(nodes) && nodes.length > 0, 'the conversation renders nodes');
    const last = nodes[nodes.length - 1] as { turn?: string } | { turn: string };
    assert.equal(last.turn, 'W', 'the waiting card renders LAST, below the work it waits for');
    // W is never inside a recap group.
    for (const group of nodes.filter((n) => (n as { recap?: boolean }).recap)) {
      const ids = (group as { ids: string[] }).ids;
      assert.ok(!ids.includes('W'), 'the waiting card must never be folded into a recap');
    }
    // R is NOT in a recap group: the carve-out makes the recap rule see the
    // last REAL turn (P, which has no answer), so R stays visible.
    const recapIds = recapped.slice();
    assert.ok(!recapIds.includes('W'), 'W must not be recap input');
    assert.ok(
      !recapIds.includes('R') || recapIds.length === 0,
      "today's function folds R into the recap because its keepCount counts the waiting card as the last turn"
    );
    const nonWaitingOrder = rendered.filter((id) => id !== 'W');
    assert.deepEqual(nonWaitingOrder.slice(0, 2), ['R', 'P'], 'the non-waiting order R -> P is preserved');

    // All-waiting: both render in send order, nothing recapped.
    rendered.length = 0; recapped.length = 0;
    const allWaiting = api.conversationTurns({
      state: 'running',
      tasks: [
        { task_id: 'W1', state: 'routed', queued: true },
        { task_id: 'W2', state: 'routed', queued: true },
      ],
    });
    assert.deepEqual(
      (allWaiting as unknown as { turn: string }[]).map((n) => n.turn),
      ['W1', 'W2'],
      'two waiting messages render in send order, in full'
    );
    assert.deepEqual(recapped, [], 'an all-waiting conversation has nothing to recap');
  });

  // ---------------------------------------------------------------- UQ9
  it('UQ9: queuedCountLabel renders U18 and the list signature counts waiting messages', () => {
    const { queuedCountLabel } = helpers(['queuedCountLabel']);
    const f = queuedCountLabel as (n: unknown) => string | null;
    assert.equal(f(2), '2 waiting');
    assert.equal(f(1), '1 waiting');
    assert.equal(f(0), null);
    assert.equal(f(undefined), null);
    assert.equal(f(null), null);
    assert.equal(f(-1), null);
    assert.equal(f(1.5), null, 'a non-integer count is not a count');

    // The list row signature must move when only queued_count changes, or the
    // waiting chip never appears until an unrelated field moves.
    const sigSrc = sliceUntil(APP_SRC, 'listSignature', '// ------');
    assert.match(sigSrc, /queued_count/, 'listSignature must include queued_count');
    const sigFactory = new Function('Date', sigSrc + '\n; return { listSignature };') as (
      d: unknown
    ) => { listSignature: (c: unknown[]) => string };
    const { listSignature } = sigFactory({ now: () => 0 });
    const row = {
      conversation_id: 'vi-0123456789ab', state: 'done', updated_at: '2026-09-17T10:00:00.000Z',
      task_count: 1, pending_input_count: 0, result_summary: 'ok', title: 't', recap: 'r',
      next_action: null, latest_step: null, request_text: 'q', latest_request_text: 'q',
      status: 'viewed', band: 'history', failed_unresolved: 0, queued_count: 0,
    };
    assert.notEqual(
      listSignature([row]),
      listSignature([{ ...row, queued_count: 1 }]),
      'a queued_count change must change the signature'
    );
  });

  // ------------------------------------------------- audit c-1 (2026-11-13)
  // runningTaskAgeMs + the "— running N min" strip suffix + the redirect
  // confirm sheet above STEER_REDIRECT_CONFIRM_MIN_MS.

  it('UQ14: runningTaskAgeMs anchors on the first non-steer task.progress ts; steer-only logs read null', () => {
    const { runningTaskAgeMs } = helpers(['runningTaskAgeMs', 'isSteerMarkerEvent']);
    const age = runningTaskAgeMs as (c: unknown, nowMs: number) => number | null;
    const NOW = Date.parse('2026-11-13T10:00:00.000Z');
    const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
    const prog = (payload: Record<string, unknown>, ts?: string) => ({ kind: 'task.progress', payload, ...(ts ? { ts } : {}) });

    assert.equal(age({ tasks: [] }, NOW), null, 'no tasks at all');
    assert.equal(age({ tasks: [{ state: 'done', events: [] }] }, NOW), null, 'no running task');
    assert.equal(age({
      tasks: [{ state: 'running', events: [
        prog({ steer_outcome: 'queued' }, iso(30 * 60000)),
        prog({ landed: true }, iso(25 * 60000)),
        prog({ turn_group: 'tg-1' }, iso(20 * 60000)),
      ] }],
    }, NOW), null, 'a task with only steer markers has produced nothing');
    assert.equal(age({ tasks: [{ state: 'running' }] }, NOW), null, 'no events array');
    assert.equal(age({
      tasks: [{ state: 'running', events: [prog({ step: 'Building' })] }],
    }, NOW), null, 'a progress event with no ts anchors nothing');
    assert.equal(age({
      tasks: [{ state: 'running', events: [prog({ step: 'Building' }, 'not-a-date')] }],
    }, NOW), null, 'an unparseable ts anchors nothing');
    // The anchor is the FIRST non-steer progress ts: earlier steer markers are
    // skipped, and a progress event without ts does not steal the anchor.
    assert.equal(age({
      tasks: [
        { state: 'done', events: [prog({ step: 'old' }, iso(300 * 60000))] },
        { state: 'running', events: [
          { kind: 'task.received', ts: iso(40 * 60000) },
          prog({ steer_outcome: 'queued' }, iso(39 * 60000)),
          prog({ step: 'started' }),
          prog({ step: 'Building' }, iso(12 * 60000)),
          prog({ step: 'Verifying' }, iso(2 * 60000)),
        ] },
      ],
    }, NOW), 12 * 60000, 'the first non-steer progress ts anchors the age');
  });

  it('UQ15: the strip keeps the pinned "Working on:" prefix and appends "— running N min" only past 60 s', () => {
    const { steerControls } = helpers(['steerControls', 'workingOnText', 'openRedirectConfirmSheet']);
    const strip = (c: unknown) => (steerControls as (...a: unknown[]) => FakeEl)(c, { mode: 'queue' }, () => {});
    const statusText = (c: unknown) => textOf(withClass(strip(c), 'steer-status')[0]);
    const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
    const running = (events: unknown[]) => ({
      state: 'running',
      tasks: [{ state: 'running', request_text: 'fix the gate', events }],
    });
    const prog = (payload: Record<string, unknown>, ts?: string) => ({ kind: 'task.progress', payload, ...(ts ? { ts } : {}) });

    assert.equal(statusText(running([prog({ step: 'Building' }, iso(12 * 60000))])),
      'Working on: fix the gate — running 12 min', 'a 12-minute-old run names its age');
    assert.equal(statusText(running([prog({ step: 'Building' }, iso(30 * 1000))])),
      'Working on: fix the gate', 'under a minute stays the legacy line');
    assert.equal(statusText(running([])),
      'Working on: fix the gate', 'no progress events stays the legacy line');
    assert.equal(statusText(running([prog({ steer_outcome: 'queued' }, iso(90 * 60000))])),
      'Working on: fix the gate', 'steer markers alone anchor nothing');
    assert.equal(statusText(running([prog({ step: 'Building' }, iso(61 * 1000))])),
      'Working on: fix the gate — running 1 min', 'just past a minute reads 1 min');
    assert.equal(statusText({ state: 'running', tasks: [], latest_request_text: 'the idle one' }),
      'Working on: the idle one', 'no running task: no age, prefix intact');
  });

  it('UQ16: an interrupt pick past the threshold opens the redirect sheet; its buttons resolve both ways', () => {
    const api = helpers(['steerControls', 'workingOnText', 'openRedirectConfirmSheet']);
    const steerControls = api.steerControls as (...a: unknown[]) => FakeEl;
    const els = api.__els as () => { sheetEl: FakeEl | null; scrimEl: FakeEl | null };
    const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
    const prog = (payload: Record<string, unknown>, ts?: string) => ({ kind: 'task.progress', payload, ...(ts ? { ts } : {}) });
    const conv = {
      state: 'running',
      tasks: [{ state: 'running', request_text: 'fix the gate', events: [prog({ step: 'Building' }, iso(12 * 60000))] }],
    };
    const choice = { mode: 'queue' as string, confirmed: false };
    const seen: string[] = [];
    const strip = steerControls(conv, choice, (m: string) => { seen.push(m); });
    const opts = withClass(strip, 'seg-opt');

    opts[0].click(); // Redirect now — 12 min running, over the 10 min threshold
    assert.equal(choice.mode, 'interrupt', 'the pick lands first');
    assert.deepEqual(seen, ['interrupt'], 'onChange fires for the pick');
    const sheet = els().sheetEl;
    assert.ok(sheet, 'the confirm sheet opens over the threshold');
    const text = textOf(sheet);
    assert.ok(text.includes('Redirect now?'), 'the sheet pill');
    assert.ok(text.includes('It stops the work that has been running for 12 minutes and starts yours.'),
      'the sheet names the running age in plain language');
    const buttons = withClass(sheet, 'act');
    assert.equal(buttons.length, 2, 'exactly two choices');
    assert.equal(textOf(buttons[0]), 'Redirect now');
    assert.equal(textOf(buttons[1]), 'Let it finish first');

    buttons[1].click(); // Let it finish first
    assert.equal(sheet.removed, true, 'the sheet closes');
    assert.equal(els().sheetEl, null, 'the sheet global clears');
    assert.equal(choice.mode, 'queue', 'the pick flips back to queue');
    assert.equal(opts[0].getAttribute('aria-checked'), 'false', 'aria restores on the interrupt option');
    assert.equal(opts[1].getAttribute('aria-checked'), 'true', 'aria restores on the queue option');
    assert.deepEqual(seen, ['interrupt', 'queue'], 'onChange re-runs as queue');
    assert.equal(choice.confirmed, false, 'a declined redirect is not a confirmed one');

    opts[0].click(); // pick interrupt again — sheet reopens
    const sheet2 = els().sheetEl;
    assert.ok(sheet2 && sheet2 !== sheet, 'a fresh sheet opens on the next pick');
    const buttons2 = withClass(sheet2 as FakeEl, 'act');
    buttons2[0].click(); // Redirect now
    assert.equal((sheet2 as FakeEl).removed, true, 'the sheet closes');
    assert.equal(choice.mode, 'interrupt', 'the interrupt pick stays');
    assert.equal(choice.confirmed, true, 'the pick is marked confirmed for this send');
    assert.deepEqual(seen, ['interrupt', 'queue', 'interrupt'], 'no extra onChange on confirm');
  });

  it('UQ17: the pick sheet never opens fresh or under the threshold', () => {
    const api = helpers(['steerControls', 'workingOnText', 'openRedirectConfirmSheet']);
    const steerControls = api.steerControls as (...a: unknown[]) => FakeEl;
    const els = api.__els as () => { sheetEl: FakeEl | null };
    const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
    const prog = (payload: Record<string, unknown>, ts?: string) => ({ kind: 'task.progress', payload, ...(ts ? { ts } : {}) });
    const convOf = (events: unknown[]) => ({
      state: 'running',
      tasks: [{ state: 'running', request_text: 'fix the gate', events }],
    });
    for (const conv of [
      convOf([prog({ step: 'Building' }, iso(9 * 60000))]),       // 9 min — under the 10 min threshold
      convOf([prog({ step: 'Building' }, iso(30 * 1000))]),       // fresh
      convOf([prog({ steer_outcome: 'queued' }, iso(30 * 60000))]), // steer markers only — no work age
      convOf([]),                                                // no progress at all
    ]) {
      const choice = { mode: 'queue' as string };
      const strip = steerControls(conv, choice, () => {});
      withClass(strip, 'seg-opt')[0].click(); // Redirect now
      assert.equal(choice.mode, 'interrupt', 'the pick itself always applies');
      assert.equal(els().sheetEl, null, 'no sheet under the threshold');
    }
  });

  it('UQ18: the send path re-checks the threshold — an unconfirmed interrupt confirm-sheets first', () => {
    const composer = sliceFn(APP_SRC, 'openComposer');
    assert.match(composer, /steer = composer\.steerPicked \? composer\.steer : replySteerMode\(live\)/,
      'the send still sends the operator pick over the send-time default');
    assert.match(composer, /steer === 'interrupt' && !composer\.confirmed/,
      'the send gates on an explicit unconfirmed interrupt pick');
    assert.match(composer, /runningTaskAgeMs\(live, Date\.now\(\)\)/,
      'the send re-measures the running age at send time — age only grows');
    assert.match(composer, /ageMs >= STEER_REDIRECT_CONFIRM_MIN_MS/,
      'the send compares against the redirect-confirm threshold');
    assert.match(composer, /openRedirectConfirmSheet\(/, 'the send opens the confirm sheet');
    assert.match(composer, /composer\.confirmed = true/, 'a confirmed pick is not asked twice');
    assert.match(composer, /composer\.steer = 'queue'/, 'letting it finish re-picks queue for the send');
    assert.match(composer, /confirmed: false/, 'the composer choice object carries the confirmed flag');
  });
});

describe('S3 - scheduled/delayed PWA rendering (scheduled-visibility spec §0)', () => {
  const NOW = Date.now();
  const MIN = 60 * 1000;
  const prog = (payload: Record<string, unknown>) => ({ kind: 'task.progress', payload });
  const isoAt = (ms: number) => new Date(ms).toISOString();

  // ---------------------------------------------------------------- S3-0
  it('S3-0: consts + word twins — DELAYED_WINDOW_MS=900000, scheduled/delayed words, delayed is ACTIVE', () => {
    assert.ok(DELAYED_WINDOW_MS_SRC, 'DELAYED_WINDOW_MS const absent from public/app.js');
    assert.equal(Number(eval(String(DELAYED_WINDOW_MS_SRC))), 900000, 'DELAYED_WINDOW_MS twin must be 900000');
    const body = /\nconst THREAD_STATUS_TEXT = \{([\s\S]*?)\};/.exec(APP_SRC)?.[1] ?? '';
    const client = Object.fromEntries([...body.matchAll(/^\s*([a-z_]+): '([^']*)',?$/gm)].map((m) => [m[1], m[2]]));
    assert.equal(client.scheduled, 'Scheduled');
    assert.equal(client.delayed, 'Delayed');
    const active = /\nconst ACTIVE_STATUSES = \[([\s\S]*?)\];/.exec(APP_SRC)?.[1] ?? '';
    assert.ok(active.includes("'delayed'"), 'ACTIVE_STATUSES must include delayed — a stale routed task keeps its Stop affordance');
    assert.ok(!active.includes("'scheduled'"), 'scheduled stays OUT of ACTIVE_STATUSES — nothing in-flight to stop');
  });

  // ---------------------------------------------------------------- S3-1
  it('S3-1: scheduledArmsFromEvents — armed renders, newest-wins, resolved clears, resolved-then-rearmed re-arms', () => {
    const { scheduledArmsFromEvents } = helpers(['scheduledArmsFromEvents']);
    const scan = scheduledArmsFromEvents as (c: unknown) => { label: string; condition: string | null; nextCheckMs: number | null }[];
    const cb = (id: string, extra: Record<string, unknown> = {}) => prog({
      step: 'Scheduled follow-up: x.',
      scheduled_callback: { id, label: 'Check billing', condition: 'quota resets', next_check_at: isoAt(NOW + 10 * MIN), attempt: 1, max_attempts: 5, ...extra },
    });
    const res = (id: string, outcome: string) => prog({ step: 'done', scheduled_resolved: { id, outcome } });
    const t = (id: string, events: unknown[]) => ({ task_id: id, state: 'done', events });

    // Armed row: exact {label, condition, nextCheckMs} shape, id NOT carried.
    const [arm] = scan({ tasks: [t('vi-aaaaaaaaaaaa', [cb('cr-deadbeef')])] });
    assert.equal(arm.label, 'Check billing');
    assert.equal(arm.condition, 'quota resets');
    assert.equal(arm.nextCheckMs, NOW + 10 * MIN);
    assert.deepEqual(Object.keys(arm).sort(), ['condition', 'label', 'nextCheckMs']);

    // Resolved clears the arm.
    assert.deepEqual(scan({ tasks: [t('vi-aaaaaaaaaaaa', [cb('cr-deadbeef'), res('cr-deadbeef', 'met')])] }), []);
    // Resolved-then-rearmed re-arms with the NEWEST callback's time.
    const [rearm] = scan({ tasks: [t('vi-aaaaaaaaaaaa', [cb('cr-deadbeef'), res('cr-deadbeef', 'met'), cb('cr-11111111', { next_check_at: isoAt(NOW + 20 * MIN) })])] });
    assert.equal(rearm.nextCheckMs, NOW + 20 * MIN, 'the newest callback wins after a resolve');
    // Two callbacks, newest LAST wins.
    const [newest] = scan({ tasks: [t('vi-aaaaaaaaaaaa', [cb('cr-deadbeef', { label: 'Old', next_check_at: isoAt(NOW + 5 * MIN) }), cb('cr-22222222', { label: 'New', next_check_at: isoAt(NOW + 30 * MIN) })])] });
    assert.equal(newest.label, 'New');
    assert.equal(newest.nextCheckMs, NOW + 30 * MIN);
    // Newest-wins is PER TASK — a resolved root arm and an armed follow-up arm coexist.
    const both = scan({ tasks: [t('root', [cb('cr-deadbeef'), res('cr-deadbeef', 'met')]), t('follow', [cb('cr-33333333')])] });
    assert.equal(both.length, 1, 'the resolved task contributes nothing; the armed sibling does');
    // Non-progress events and plain steps never arm.
    assert.deepEqual(scan({ tasks: [t('x', [{ kind: 'task.completed', payload: { scheduled_callback: { id: 'cr-x' } } }, prog({ step: 'plain step' })])] }), []);
    assert.deepEqual(scan({ tasks: [] }), []);
    assert.deepEqual(scan(null), []);
  });

  // ---------------------------------------------------------------- S3-2
  it('S3-2: the scheduled card renders the arm — Scheduled pill, label, Next check time, Checks line, no ids', () => {
    const { scheduledCard } = helpers(['scheduledArmsFromEvents', 'scheduledCard']);
    const card = scheduledCard as (c: unknown) => FakeEl | null;
    const conv = {
      tasks: [{
        task_id: 'vi-0123456789ab', state: 'done',
        events: [prog({
          step: 'Scheduled follow-up: billing reset. Checks quota resets. Next check soon.',
          scheduled_callback: { id: 'cr-deadbeef', label: 'Billing reset check', condition: 'quota resets', next_check_at: isoAt(NOW + 15 * MIN), attempt: 1, max_attempts: 5 },
        })],
      }],
    };
    const el = card(conv);
    assert.ok(el, 'an armed callback renders a card');
    const pills = withClass(el, 'waiting-pill');
    assert.equal(pills.length, 1);
    assert.equal(textOf(pills[0]), 'Scheduled');
    const text = textOf(el);
    assert.ok(text.includes('Billing reset check'), 'the label line renders');
    assert.ok(text.includes('Next check: ' + new Date(NOW + 15 * MIN).toLocaleString()), 'plain toLocaleString time');
    assert.ok(text.includes('Checks: quota resets'), 'the condition line renders');
    assert.ok(!text.includes('cr-deadbeef'), 'no ids in the card');
    assert.ok(!text.includes('vi-0123456789ab'), 'no ids in the card');
    assert.ok(!text.includes('attempt'), 'no marker internals in the card');
  });

  // ---------------------------------------------------------------- S3-3
  it('S3-3: resolved clears the card; a null condition omits the Checks line', () => {
    const { scheduledCard } = helpers(['scheduledArmsFromEvents', 'scheduledCard']);
    const card = scheduledCard as (c: unknown) => FakeEl | null;
    const resolved = {
      tasks: [{ task_id: 'x', state: 'done', events: [
        prog({ scheduled_callback: { id: 'cr-deadbeef', label: 'L', condition: 'c', next_check_at: isoAt(NOW + MIN) } }),
        prog({ scheduled_resolved: { id: 'cr-deadbeef', outcome: 'met' } }),
      ] }],
    };
    assert.equal(card(resolved), null, 'a resolved arm clears the card');
    const noCondition = {
      tasks: [{ task_id: 'x', state: 'done', events: [
        prog({ scheduled_callback: { id: 'cr-1', label: 'L', condition: null, next_check_at: isoAt(NOW + MIN) } }),
      ] }],
    };
    const el = card(noCondition);
    assert.ok(el);
    assert.ok(!textOf(el).includes('Checks:'), 'a null condition renders no Checks line');
    assert.equal(withClass(el, 'waiting-label').length, 2, 'label + time lines only');
  });

  // ---------------------------------------------------------------- S3-4
  it('S3-4: an overdue arm flips the card to the Delayed variant (§0 exact text)', () => {
    const { scheduledCard } = helpers(['scheduledArmsFromEvents', 'scheduledCard']);
    const card = scheduledCard as (c: unknown) => FakeEl | null;
    const dueAt = NOW - 20 * MIN; // 20 min ago > 15 min window → overdue
    const conv = {
      tasks: [{ task_id: 'x', state: 'done', events: [
        prog({ scheduled_callback: { id: 'cr-9', label: 'Stale arm', condition: 'cond', next_check_at: isoAt(dueAt) } }),
      ] }],
    };
    const el = card(conv);
    assert.ok(el);
    assert.equal(textOf(withClass(el, 'waiting-pill')[0]), 'Delayed', 'an overdue arm reads Delayed');
    const text = textOf(el);
    assert.ok(text.includes("Was due to check " + new Date(dueAt).toLocaleString() + " — it hasn't started yet."), '§0 delayed line');
    assert.ok(!text.includes('Next check:'), 'the overdue variant replaces the Next check line');
    assert.ok(!text.includes('Checks:'), 'the overdue variant replaces the condition line');
    // Inside the window it stays Scheduled.
    const fresh = {
      tasks: [{ task_id: 'x', state: 'done', events: [
        prog({ scheduled_callback: { id: 'cr-9', label: 'Fresh arm', next_check_at: isoAt(NOW - 10 * MIN) } }),
      ] }],
    };
    const freshEl = card(fresh);
    assert.ok(freshEl);
    assert.equal(textOf(withClass(freshEl, 'waiting-pill')[0]), 'Scheduled', '10 min overdue is inside the 15 min window');
  });

  // ---------------------------------------------------------------- S3-5
  it('S3-5: the card is dispatched inside renderConversationBody, before the turns list', () => {
    const body = sliceFn(APP_SRC, 'renderConversationBody');
    assert.match(body, /scheduledCard\(conv\)/, 'renderConversationBody must build the scheduled card');
    assert.match(body, /CANFAIL_S3_SCHEDULED_CARD_NEUTER/, 'the dispatch is flag-gated for the can-fail proof');
    const cardIdx = body.indexOf('schedCard ? [schedCard]');
    const logIdx = body.indexOf('summary, log');
    assert.ok(cardIdx !== -1 && logIdx !== -1 && cardIdx < logIdx, 'the card lands after the origin banner and before the turns list');
  });

  // ---------------------------------------------------------------- S3-6
  it('S3-6: waitingActions — one compact line: Delayed (stale, no blocker) / Queued (blocker live) / Starting soon (fresh, no blocker)', () => {
    const { waitingActions } = helpers(['workingOnText', 'bulkRedirectCount', 'waitingActions']);
    const act = waitingActions as (t: unknown, c: unknown) => FakeEl;
    const waitingTask = (ageMs: number) => ({
      task_id: 'W', state: 'routed', request_text: 'the queued one',
      updated_at: isoAt(NOW - ageMs),
      events: [prog({ steer_outcome: 'queued' })],
    });
    const pillOf = (el: FakeEl): string => textOf(withClass(el, 'waiting-pill')[0]);
    // Stale + no sibling work → Delayed, the only variant with words beside the pill.
    const delayed = act(waitingTask(20 * MIN), { state: 'done', tasks: [waitingTask(20 * MIN), { task_id: 'D', state: 'done' }] });
    assert.equal(pillOf(delayed), 'Delayed');
    assert.equal(textOf(withClass(delayed, 'waiting-label')[0]), 'It hasn\u2019t started.', 'the delayed hint is one short sentence');
    assert.equal(withClass(delayed, 'waiting-acts').length, 1, 'the delayed card keeps the two actions');
    assert.ok(textOf(delayed).includes('Redirect now'), 'with nothing above, the N=0 label keeps the single-prompt verb');
    assert.ok(!textOf(delayed).includes('Answer together now'), 'no together-answer claim with an empty queue above');
    // …and with messages waiting above, it names the together-answer.
    const queuedAbove = act(waitingTask(20 * MIN), {
      state: 'done',
      tasks: [
        { task_id: 'W0', state: 'routed', events: [prog({ steer_outcome: 'queued' })] },
        waitingTask(20 * MIN),
        { task_id: 'D', state: 'done' },
      ],
    });
    assert.ok(textOf(queuedAbove).includes('Answer together now'), 'N>=1 names the together-answer');
    assert.ok(!textOf(queuedAbove).includes('Start now'), 'never the ambiguous "Start now"');
    assert.ok(!textOf(delayed).includes('Start now'), 'never the ambiguous "Start now"');
    assert.ok(textOf(delayed).includes('Cancel'));
    // Busy (stale or fresh) → Queued: pill only, and the running task's title is NOT repeated.
    const busyConv = {
      state: 'running',
      tasks: [waitingTask(20 * MIN), { task_id: 'R', state: 'running', request_text: 'fix the login gate' }],
      latest_request_text: 'fix the login gate',
    };
    for (const ageMs of [20 * MIN, 2 * MIN]) {
      const busy = act(waitingTask(ageMs), busyConv);
      assert.equal(pillOf(busy), 'Queued', 'a live blocker keeps it Queued, never Delayed');
      assert.equal(withClass(busy, 'waiting-label').length, 0, 'no sentence beside a Queued pill');
      assert.ok(!textOf(busy).includes('fix the login gate'), 'the running task title is not repeated');
      assert.ok(!textOf(busy).includes('behind'), 'no "behind:" label');
      assert.equal(withClass(busy, 'waiting-acts').length, 1, 'the two actions stay one tap away');
    }
    // Fresh + no blocker → Starting soon, pill only.
    const fresh = act(waitingTask(2 * MIN), { state: 'done', tasks: [waitingTask(2 * MIN)] });
    assert.equal(pillOf(fresh), 'Starting soon');
    assert.equal(withClass(fresh, 'waiting-label').length, 0);
  });

  it('S3-6b: the waiting pill can never wrap, and a queued pill is neutral (only Delayed keeps the accent)', () => {
    const pillRule = /\.waiting-pill\s*\{[^}]*\}/.exec(STYLES_SRC)?.[0] ?? '';
    assert.match(pillRule, /white-space:\s*nowrap/, 'the pill never breaks onto two lines');
    assert.match(pillRule, /flex:\s*none/, 'the pill never shrinks beside a long neighbour');
    assert.match(STYLES_SRC, /\.waiting-compact \.waiting-pill\s*\{[^}]*var\(--raised\)[^}]*var\(--dim\)/, 'queued pill is neutral');
    assert.match(STYLES_SRC, /\.waiting-compact\.waiting-delayed \.waiting-pill\s*\{[^}]*var\(--accent-tint\)/, 'delayed pill keeps the accent');
    assert.match(STYLES_SRC, /\.waiting-act\s*\{[^}]*min-height:\s*44px/, 'light text buttons keep the 44px touch target');
    assert.match(STYLES_SRC, /\.waiting-act\s*\{[^}]*color:\s*var\(--dim\)/, 'a quiet state has quiet actions');
    assert.match(STYLES_SRC, /\.waiting-compact\.waiting-delayed \.waiting-act\s*\{[^}]*var\(--accent-ink\)/, 'only Delayed gets accent actions');
    assert.match(STYLES_SRC, /\.waiting-compact\s*\{[^}]*margin-top:\s*-18px/, 'the status hugs its own message');
  });

  // ---------------------------------------------------------------- S3-7
  it('S3-7: scheduled payloads are NOT steer markers — they keep rendering as work-log steps', () => {
    const { isSteerMarkerEvent } = helpers(['isSteerMarkerEvent']);
    const f = isSteerMarkerEvent as (e: unknown) => boolean;
    assert.equal(f(prog({ step: 'Scheduled follow-up: x.', scheduled_callback: { id: 'cr-1' } })), false, 'a scheduled_callback marker is work-log text, not a steer marker');
    assert.equal(f(prog({ step: 'done', scheduled_resolved: { id: 'cr-1', outcome: 'met' } })), false, 'a scheduled_resolved marker is work-log text, not a steer marker');
    // The busy-set exclusion twin: the delayed card still excludes the
    // candidate itself and counts the same three states as the server.
    assert.match(APP_SRC, /task_id !== task\.task_id && \(t\.state === 'running' \|\| t\.state === 'transcribing' \|\| t\.state === 'awaiting_input'\)/,
      'the waitingActions busy set stays the server twin');
  });
});

// ------------------------------------------------- Stop (openStopConfirmSheet)
describe('openStopConfirmSheet Stop uses conversation cancel unless a live background run is on a terminal task', () => {
  interface StopEl {
    tag: string;
    attrs: Record<string, unknown>;
    children: Array<StopEl | string>;
    handlers: Record<string, Array<(e?: unknown) => void>>;
    addEventListener(k: string, fn: (e?: unknown) => void): void;
    append(...kids: unknown[]): void;
    setAttribute(k: string, v: unknown): void;
    focus(): void;
  }

  function fakeH(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): StopEl {
    const el: StopEl = {
      tag, attrs: attrs ?? {}, children: [], handlers: {},
      addEventListener(k, fn) { (el.handlers[k] ??= []).push(fn); },
      append(...kids) { el.children.push(...(kids as Array<StopEl | string>)); },
      setAttribute() {},
      focus() {},
    };
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as (e?: unknown) => void);
    }
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.children.push(c as StopEl | string);
    }
    return el;
  }

  function findYesStop(el: StopEl): StopEl | null {
    if (el.tag === 'button' && el.children.some((c) => typeof c === 'string' && c === 'Yes, stop')) return el;
    for (const c of el.children) {
      if (typeof c === 'string') continue;
      const hit = findYesStop(c);
      if (hit) return hit;
    }
    return null;
  }

  async function runStop(conv: Record<string, unknown>, view = 'conversation'): Promise<{
    apiCalls: Array<{ path: string; opts: Record<string, unknown> }>;
    refreshConversationCalls: number;
    refreshConversationsArgs: unknown[];
    notices: string[];
  }> {
    const src = sliceFn(APP_SRC, 'openStopConfirmSheet');
    const apiCalls: Array<{ path: string; opts: Record<string, unknown> }> = [];
    const notices: string[] = [];
    let refreshConversationCalls = 0;
    const refreshConversationsArgs: unknown[] = [];
    const appended: StopEl[] = [];
    const documentStub = {
      activeElement: null,
      body: { append(...nodes: StopEl[]) { appended.push(...nodes); } },
      createElement(tag: string) { return fakeH(tag, null); },
      createTextNode(t: string) { return t; },
    };
    const factory = new Function(
      'api', 'refreshConversation', 'refreshConversations', 'showNotice', 'isTerminal',
      'closeSheet', 'armSheetKeyboard', 'h', 'document', 'state',
      `let sheetEl = null; let scrimEl = null; let sheetTrigger = null; let sheetKeyHandler = null;\n` +
      `${src}\n; return { openStopConfirmSheet };`
    ) as (...args: unknown[]) => { openStopConfirmSheet: (c: unknown) => void };
    const { openStopConfirmSheet } = factory(
      async (path: string, opts: Record<string, unknown> = {}) => { apiCalls.push({ path, opts }); return {}; },
      async () => { refreshConversationCalls++; },
      async (force: unknown) => { refreshConversationsArgs.push(force); },
      (msg: string) => { notices.push(msg); },
      (s: unknown) => ['done', 'failed', 'cancelled', 'transcribe_failed'].includes(String(s)),
      () => {},
      () => {},
      fakeH,
      documentStub,
      { view },
    );
    openStopConfirmSheet(conv);
    const sheet = appended.find((n) => n.tag === 'div' && (n.attrs as { class?: string }).class === 'sheet');
    assert.ok(sheet, 'confirm sheet rendered');
    const yes = findYesStop(sheet);
    assert.ok(yes, 'Yes, stop button rendered');
    for (const fn of yes.handlers.click ?? []) fn();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    return { apiCalls, refreshConversationCalls, refreshConversationsArgs, notices };
  }

  it('delayed + done + no live background run: Yes, stop posts POST /conversations/:id/cancel and refreshes both', async () => {
    const conv = { status: 'delayed', state: 'done', latest_task_id: 'vi-aaaaaaaaaaaa', conversation_id: 'vi-bbbbbbbbbbbb', orchestration_active: false };
    const out = await runStop(conv, 'conversation');
    assert.equal(out.apiCalls.length, 1, 'exactly one API call');
    assert.equal(out.apiCalls[0].path, '/conversations/vi-bbbbbbbbbbbb/cancel', 'conversation cancel, NOT /tasks/:id/cancel');
    assert.equal(out.apiCalls[0].opts.method, 'POST');
    assert.deepEqual(out.apiCalls[0].opts.headers, { 'Content-Type': 'application/json' });
    assert.equal(out.apiCalls[0].opts.body, '{}');
    assert.ok(!out.apiCalls.some((c) => c.path === '/tasks/vi-aaaaaaaaaaaa/cancel'), 'never hits the done latest_task_id cancel');
    assert.equal(out.refreshConversationCalls, 1, 'refreshConversation called (viewing conversation)');
    assert.deepEqual(out.refreshConversationsArgs, [true], 'refreshConversations(true) called');
  });

  it('not viewing a conversation: conversation cancel still refreshes conversations', async () => {
    const conv = { status: 'delayed', state: 'done', latest_task_id: 'vi-aaaaaaaaaaaa', conversation_id: 'vi-bbbbbbbbbbbb', orchestration_active: false };
    const out = await runStop(conv, 'conversations');
    assert.equal(out.apiCalls[0].path, '/conversations/vi-bbbbbbbbbbbb/cancel');
    assert.equal(out.refreshConversationCalls, 0, 'refreshConversation only when viewing the conversation');
    assert.deepEqual(out.refreshConversationsArgs, [true]);
  });

  it('state done + orchestration_active true (live background run on a terminal task): keeps POST /tasks/:id/cancel', async () => {
    const conv = { status: 'delayed', state: 'done', latest_task_id: 'vi-aaaaaaaaaaaa', conversation_id: 'vi-bbbbbbbbbbbb', orchestration_active: true };
    const out = await runStop(conv, 'conversation');
    assert.equal(out.apiCalls.length, 1);
    assert.equal(out.apiCalls[0].path, '/tasks/vi-aaaaaaaaaaaa/cancel', 'live-background-run stop contract preserved');
    assert.equal(out.apiCalls[0].opts.method, 'POST');
    assert.ok(!out.apiCalls.some((c) => c.path === '/conversations/vi-bbbbbbbbbbbb/cancel'));
    assert.equal(out.refreshConversationCalls, 1);
    assert.deepEqual(out.refreshConversationsArgs, [true]);
  });
});
