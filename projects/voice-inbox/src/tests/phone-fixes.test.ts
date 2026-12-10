/**
 * Phone-fix wave (2026-10-18, shell v149) — three operator-reported fixes:
 *
 *   Fix 1  .cap-bar width overflow on phones: the translateX(-50%) centering
 *          is replaced by two-sided insets so the bar can never exceed the
 *          viewport, and the controls row wraps.
 *   Fix 2  the steer choice returns to the recording bar as a one-tap cycle
 *          chip (After current ⇄ Redirect now) on steerable reply captures,
 *          writing back through state.capture.steer and re-deriving the stop
 *          button + nudge wording live.
 *   Fix 3  the earlier-conversation fold collapses only SEEN turns — turns
 *          newer than the conversation's last view stamp (the same viewed_at
 *          the read-mark upload posts) stay expanded by default.
 *
 * Source-pin idiom (capture-bar / steer-queue-ui harness): slice the REAL
 * functions out of public/app.js and drive them — the steer chip test runs a
 * real click through the sliced composerSteerChip with the REAL label tables
 * (openSheet retired into openComposer 2026-10-24), and the fold test drives
 * the sliced conversationTurns over a payload split by viewed_at.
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

/** Minimal fake h(): enough of the app's element builder for the composer
 *  chip — props copied onto the node (onclick/aria/title usable), children
 *  kept in order, setAttribute + textContent live. */
function fakeH(tag: string, props: Record<string, unknown> = {}, ...children: unknown[]): FakeNode {
  const el: FakeNode = {
    tag,
    props: { ...props },
    children: [],
    textContent: '',
    setAttribute(name: string, v: unknown) { this.props[name] = v; },
  };
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v as string;
    else if (k === 'id') el.id = v as string;
    else (el as unknown as Record<string, unknown>)[k] = v;
  }
  for (const c of children) if (c !== null && c !== undefined) el.children.push(c);
  // DOM semantics: an element whose children are all text has that text as
  // its textContent (the real h() builds spans of label strings).
  if (el.children.length && el.children.every((c) => typeof c === 'string')) {
    el.textContent = (el.children as string[]).join('');
  }
  return el;
}

interface FakeNode {
  tag: string;
  props: Record<string, unknown>;
  children: unknown[];
  className?: string;
  id?: string;
  textContent: string;
  setAttribute(name: string, v: unknown): void;
  [key: string]: unknown;
}

function walk(el: unknown, className: string): FakeNode | null {
  if (!el || typeof el !== 'object') return null;
  const n = el as FakeNode;
  if (typeof n.className === 'string' && n.className.split(/\s+/).includes(className)) return n;
  for (const c of n.children || []) {
    const hit = walk(c, className);
    if (hit) return hit;
  }
  return null;
}

describe('phone fixes: cap-bar width (Fix 1)', () => {
  it('the bar uses two-sided insets — it cannot exceed the viewport', () => {
    const css = capBarCss();
    assert.match(css, /left: 12px; right: 12px;/, 'two-sided insets replace the translateX centering');
    assert.doesNotMatch(css, /translateX\(-50%\)/, 'the centering transform is gone (it let nowrap content spill)');
    assert.match(css, /width: auto; max-width: 680px; margin: 0 auto;/,
      'width auto + max-width + auto margins: full-bleed on phones, capped + centred on desktop');
    assert.doesNotMatch(css, /100vw/, 'no viewport-width formula left in the block — insets own the sizing');
  });

  it('the controls row wraps instead of spilling at 390px', () => {
    const m = /\.cap-bar-controls \{([^}]*)\}/.exec(CSS_SRC);
    assert.ok(m, '.cap-bar-controls block not found');
    assert.match(m![1], /flex-wrap: wrap;/, 'the attach chip wraps gracefully instead of squeezing off-screen');
  });
});

describe('phone fixes: steer cycle chip (Fix 2; unified composer 2026-10-24)', () => {
  // The chip is composerSteerChip(holder, onChange): a tap cycles the shared
  // three-position steer on the composer's own holder (holder.steer +
  // holder.steerPicked) and fires onChange — the composer's paintPrimary
  // re-derives the primary label via sendLabelFor/recordingStopLabels.

  it('a steerable reply composer renders the cycle chip; a tap cycles auto → interrupt → queue → auto', () => {
    const holder = { steer: 'auto' as string, steerPicked: false };
    const sent: string[] = [];
    // The REAL chip + the REAL label tables — nothing hand-copied.
    const factory = new Function(
      'h', sliceFn(APP_SRC, 'composerSteerChip') + '\n; return { composerSteerChip };',
    );
    const { composerSteerChip } = factory(fakeH) as {
      composerSteerChip: (holder: { steer: string; steerPicked: boolean }, onChange: (m: string) => void) => FakeNode;
    };
    const chip = composerSteerChip(holder, (m) => sent.push(m));
    assert.ok(chip, 'the steer chip is built');
    const label = chip.children[0] as FakeNode;
    assert.equal(label.textContent, 'Auto', 'the label names the CURRENT outcome (the auto default)');

    // The REAL send-label wiring (openComposer): while a take is live the
    // primary shows the stop label; otherwise the send label.
    const sendLabelSrc = sliceFn(APP_SRC, 'openComposer');
    assert.match(sendLabelSrc, /recordingStopLabels\(m\)\.stop/, 'the stop label derives from the shared table');
    assert.match(sendLabelSrc, /sendButtonLabel\(m\)/, 'the send label derives from the shared table');
    assert.match(sendLabelSrc, /sendBtn\.setAttribute\('aria-label', label\)/, 'the aria-label follows the repaint');
    assert.match(sendLabelSrc, /sendBtn\.title = label/, 'the title follows the repaint');

    // Tap 1: auto → interrupt, everywhere it must land.
    (chip as unknown as { onclick: () => void }).onclick();
    assert.equal(holder.steer, 'interrupt', 'the cycle writes back to the shared holder (the send path reads it there)');
    assert.equal(holder.steerPicked, true, 'a tap marks the pick — send-time derivation must not override it');
    assert.equal(label.textContent, 'Redirect now', 'the chip label flips');
    assert.deepEqual(sent, ['interrupt'], 'onChange fires so the bar repaints the primary label');
    // Tap 2: interrupt → queue.
    (chip as unknown as { onclick: () => void }).onclick();
    assert.equal(holder.steer, 'queue', 'the three-position cycle passes through queue');
    assert.equal(label.textContent, 'After current', 'the queue label');
    // Tap 3: queue → auto (the RESET position — cycling back sends 'auto' again).
    (chip as unknown as { onclick: () => void }).onclick();
    assert.equal(holder.steer, 'auto', 'cycling back to auto returns steer auto (the brain decides)');
    assert.equal(label.textContent, 'Auto', 'the label names auto again');
  });

  it('a non-steerable capture renders no chip', () => {
    // The composer gates the chip on the shared steerable predicate at bar
    // build: `steerable` is false for feedback, fresh conversations and every
    // terminal state, so no chip exists for them (structural pin — the chip
    // is only appended to the pill row inside `if (steerable)`).
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /if \(steerable\) \{\s*steerChip = composerSteerChip\(composer/,
      'the chip is gated on steerable — a finished conversation gets none');
    assert.match(bar, /const steerable = !capture && isReply && steerableConversation\(o\.conv\)/,
      'steerable derives from the shared predicate (capture = feedback OR fork; 2026-12-07 fork wave)');
  });

  it('the chip rides the pill row (first row) and stays before .chip-flash in styles.css', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.match(bar, /cap-bar-pill-row' \}, \.\.\.pillChildren, steerChip, closeBtn/,
      'the chip rides the pill row, ahead of the close control');
    const chip = sliceFn(APP_SRC, 'composerSteerChip');
    assert.match(chip, /holder\.steer = next/, 'the cycle writes through the shared holder (never a local-only copy)');
    assert.match(chip, /holder\.steerPicked = true/, 'the pick is marked for the send path');
    assert.match(chip, /onChange\(next\)/, 'the repaint hook fires on every cycle');
    assert.doesNotMatch(bar, /steerControls\(/, 'the full strip stays retired on the bar (UQ7 pin)');
    const steer = CSS_SRC.indexOf('.cap-bar-steer {');
    const flash = CSS_SRC.indexOf('.chip-flash {');
    assert.ok(steer !== -1 && flash !== -1 && steer < flash, 'the .cap-bar-steer rule sits before .chip-flash (T4c: last rule)');
  });
});

describe('composer target line (2026-11-15 design review)', () => {
  it('names the target on its own line, only when it is not on screen, never as a squeezed "into …" chip', () => {
    const bar = sliceFn(APP_SRC, 'openComposer');
    assert.doesNotMatch(bar, /'into '/, 'the squeezed "into “…”" context is gone');
    assert.match(bar, /const replyTargetOnScreen = isReply && !capture && state\.view === 'conversation'/,
      'an on-screen conversation is not repeated in the composer');
    assert.match(bar, /isReply && !replyTargetOnScreen\) \{\s*targetLine = h\('p', \{ class: 'cap-bar-target clamp2' \}, 'Replying to: '/,
      'off screen, the full name gets its own line');
    assert.match(bar, /cap-bar-pill-row' \}, \.\.\.pillChildren, steerChip, closeBtn\),\s*targetLine,/,
      'the line sits directly under the pill row');
    assert.match(CSS_SRC, /\.cap-bar-target\s*\{[^}]*color:\s*var\(--dim\)/, 'tokens only');
  });

  it('the model chip and close sit together on the right of the pill row', () => {
    assert.match(CSS_SRC, /\.cap-bar-pill-row \.composer-model-chip\s*\{\s*margin-left:\s*auto;/, 'the chip takes the auto margin');
    assert.match(CSS_SRC, /\.cap-bar-pill-row \.composer-model-chip ~ \.composer-close\s*\{\s*margin-left:\s*0;/, 'close follows the chip');
    assert.match(CSS_SRC, /\.composer-close\s*\{\s*margin-left:\s*auto;/, 'with no chip (new / feedback), close is still right-aligned');
  });
});

describe('phone fixes: seen-aware fold (Fix 3)', () => {
  const RECAP_CLASS = 'recap';
  const TURN_CLASS = 'turn';

  /** Drive the REAL conversationTurns with recording stubs. */
  function turns(conv: unknown) {
    const recapped: string[] = [];
    const rendered: string[] = [];
    const factory = new Function(
      'isWaitingTask', 'newestAnsweredRequest', 'turnHasAnswer', 'earlierRecapSection', 'renderTurnContent', 'isPendingFollowup',
      sliceFn(APP_SRC, 'conversationTurns') + '\n; return { conversationTurns };',
    );
    const api = factory(
      () => false,
      () => null,
      (t: { state?: string }) => t.state === 'done' || t.state === 'awaiting_input',
      (tasks: { task_id: string }[]) => {
        recapped.push(...tasks.map((t) => t.task_id));
        return { [RECAP_CLASS]: true, ids: tasks.map((t) => t.task_id) };
      },
      (t: { task_id: string }) => { rendered.push(t.task_id); return [{ [TURN_CLASS]: t.task_id }]; },
      () => false, // follow-ups v2: no pending follow-up in these fixtures
    ) as { conversationTurns: (c: unknown) => unknown[] };
    const nodes = api.conversationTurns(conv);
    return { nodes, recapped, rendered };
  }

  it('a turn newer than viewed_at stays expanded; an older turn folds', () => {
    const conv = {
      conversation_id: 'vi-0123456789ab',
      state: 'done',
      viewed_at: '2026-10-18T10:00:00Z',
      tasks: [
        { task_id: 'old', state: 'done', created_at: '2026-10-18T09:00:00Z', updated_at: '2026-10-18T09:05:00Z' },
        { task_id: 'new', state: 'done', created_at: '2026-10-18T11:00:00Z', updated_at: '2026-10-18T11:05:00Z' },
      ],
    };
    const { recapped, rendered } = turns(conv);
    assert.deepEqual(recapped, ['old'], 'the seen turn is the fold\'s only input');
    assert.deepEqual(rendered, ['new'], 'the unseen last turn renders in full');
  });

  it('an unseen MIDDLE turn renders expanded, in send order, between fold and shown', () => {
    const conv = {
      conversation_id: 'vi-0123456789ab',
      state: 'done',
      viewed_at: '2026-10-18T10:00:00Z',
      tasks: [
        { task_id: 'old', state: 'done', created_at: '2026-10-18T09:00:00Z', updated_at: '2026-10-18T09:05:00Z' },
        { task_id: 'mid', state: 'done', created_at: '2026-10-18T11:30:00Z', updated_at: '2026-10-18T11:35:00Z' },
        { task_id: 'last', state: 'done', created_at: '2026-10-18T12:00:00Z', updated_at: '2026-10-18T12:01:00Z' },
      ],
    };
    const { recapped, rendered } = turns(conv);
    assert.deepEqual(recapped, ['old'], 'only the seen turn folds');
    assert.deepEqual(rendered, ['mid', 'last'], 'the unseen turn renders in full, in send order, ahead of the shown turn');
  });

  it('a turn answered AFTER the view stamp counts as unseen (updated_at, not created_at)', () => {
    const conv = {
      conversation_id: 'vi-0123456789ab',
      state: 'done',
      viewed_at: '2026-10-18T10:00:00Z',
      tasks: [
        { task_id: 'asked-before', state: 'done', created_at: '2026-10-18T09:50:00Z', updated_at: '2026-10-18T10:20:00Z' },
        { task_id: 'last', state: 'done', created_at: '2026-10-18T10:25:00Z', updated_at: '2026-10-18T10:26:00Z' },
      ],
    };
    const { recapped, rendered } = turns(conv);
    assert.deepEqual(recapped, [], 'the late-answered turn must not hide behind the fold');
    assert.deepEqual(rendered, ['asked-before', 'last']);
  });

  it('no view stamp in the payload keeps the old all-folded default', () => {
    const conv = {
      conversation_id: 'vi-0123456789ab',
      state: 'done',
      tasks: [
        { task_id: 'a', state: 'done', created_at: '2026-10-18T09:00:00Z', updated_at: '2026-10-18T09:05:00Z' },
        { task_id: 'b', state: 'done', created_at: '2026-10-18T11:00:00Z', updated_at: '2026-10-18T11:05:00Z' },
      ],
    };
    const { recapped, rendered } = turns(conv);
    assert.deepEqual(recapped, ['a'], 'without a stamp every earlier turn folds (the pre-wave default)');
    assert.deepEqual(rendered, ['b']);
  });

  it('a turn carrying a PENDING ask never folds, however old its stamp (vi-63f56f260012)', () => {
    // The incident: a follow-up card delivered 2026-11-02 after the operator
    // last viewed the thread; the still-open form ask on the 10-31 turn
    // counted as "seen" and hid behind the collapsed earlier-messages bar.
    const conv = {
      conversation_id: 'vi-63f56f260012',
      state: 'awaiting_input',
      viewed_at: '2026-11-02T06:36:52Z',
      tasks: [
        {
          task_id: 'ask', state: 'awaiting_input',
          created_at: '2026-10-31T13:29:21Z', updated_at: '2026-10-31T13:35:09Z',
          input_requests: [{ request_id: 'ir-3d5444b3a95b', status: 'pending', kind: 'form' }],
        },
        { task_id: 'card', state: 'done', created_at: '2026-11-02T03:35:45Z', updated_at: '2026-11-02T03:35:45Z' },
      ],
    };
    const { recapped, rendered } = turns(conv);
    assert.deepEqual(recapped, [], 'a live question is not a seen turn — the fold takes nothing');
    assert.deepEqual(rendered, ['ask', 'card'], 'the pending-ask turn renders expanded, ahead of the newer card');
  });

  it('an ANSWERED or expired ask does not pin its turn open — the fold still takes it', () => {
    const conv = {
      conversation_id: 'vi-0123456789ab',
      state: 'done',
      viewed_at: '2026-10-18T10:00:00Z',
      tasks: [
        {
          task_id: 'answered-ask', state: 'done',
          created_at: '2026-10-18T09:00:00Z', updated_at: '2026-10-18T09:05:00Z',
          input_requests: [{ request_id: 'ir-a', status: 'answered' }],
        },
        { task_id: 'last', state: 'done', created_at: '2026-10-18T11:00:00Z', updated_at: '2026-10-18T11:05:00Z' },
      ],
    };
    const { recapped, rendered } = turns(conv);
    assert.deepEqual(recapped, ['answered-ask'], 'a settled ask folds like any seen turn');
    assert.deepEqual(rendered, ['last']);
  });
});

describe('unread fold: mail rule, snapshot at open (2026-11-09)', () => {
  type T = { task_id: string; state: string; created_at: string; updated_at: string };
  const T0 = '2026-11-09T08:00:00Z'; // the read-before-open stamp used below

  function task(id: string, at: string): T {
    return { task_id: id, state: 'done', created_at: at, updated_at: at };
  }

  /** The REAL conversationTurns, recording which ids fold vs render. */
  function fold(conv: unknown) {
    const recapped: string[] = [];
    const rendered: string[] = [];
    const factory = new Function(
      'isWaitingTask', 'newestAnsweredRequest', 'turnHasAnswer', 'earlierRecapSection', 'renderTurnContent', 'isPendingFollowup',
      sliceFn(APP_SRC, 'conversationTurns') + '\n; return { conversationTurns };',
    );
    const api = factory(
      () => false, () => null,
      (t: { state?: string }) => t.state === 'done',
      (tasks: { task_id: string }[]) => { recapped.push(...tasks.map((t) => t.task_id)); return { recap: true }; },
      (t: { task_id: string }) => { rendered.push(t.task_id); return [{ turn: t.task_id }]; },
      () => false, // follow-ups v2: no pending follow-up in these fixtures
    ) as { conversationTurns: (c: unknown) => unknown[] };
    api.conversationTurns(conv);
    return { recapped, rendered };
  }

  /** The REAL refreshConversation over a simulated server whose viewed_at
   *  advances once postConversationViewed fires (the production mechanism). */
  function openSession() {
    const server = { viewed_at: null as string | null, tasks: [] as T[] };
    const st: Record<string, unknown> = { conversationId: 'vi-0123456789ab', conversation: null, signature: '', foldOpenViewedAt: undefined, foldOpen: null, openScrolled: false };
    const scrolls: unknown[] = [];
    const margins: unknown[] = []; // scroll-margin-bottom on the target AT the moment it scrolls
    let rendered: Record<string, unknown> | null = null;
    let sigN = 0;
    const lastEl = { style: {} as Record<string, string>, scrollIntoView: (o: unknown) => { scrolls.push(o); margins.push(lastEl.style.scrollMarginBottom); } };
    const factory = new Function(
      'state', 'api', 'clearNotice', 'showNotice', 'notice', 'h', 'postConversationViewed',
      'closeConversationNotifications', 'checkSteerOutcomes', 'annHydrateConversation', 'annRefreshConversation',
      'conversationSignature', 'perfNow', 'perfAfterRender', 'renderConversationBody', 'syncLiveWatch', 'document',
      sliceFn(APP_SRC, 'refreshConversation') + '\n; return { refreshConversation };',
    );
    const noop = () => undefined;
    const api = factory(
      st,
      async () => ({ conversation: { conversation_id: 'vi-0123456789ab', state: 'done', viewed_at: server.viewed_at, tasks: [...server.tasks] } }),
      noop, noop, noop, noop,
      (c: { viewed_at: string | null }) => { void c; /* the POST lands: stamp advances for the NEXT fetch */ server.viewed_at = '2026-11-09T12:00:00Z'; },
      noop, noop, () => Promise.resolve(0), noop,
      () => `sig${sigN++}`, () => 0, noop,
      (c: Record<string, unknown>) => { rendered = c; },
      noop, { getElementById: () => null, querySelector: () => ({ lastElementChild: lastEl }) },
    ) as { refreshConversation: () => Promise<void> };
    return {
      server, st, scrolls, margins,
      poll: async () => { await api.refreshConversation(); return rendered; },
      reopen: () => { st.foldOpenViewedAt = undefined; st.foldOpen = null; st.openScrolled = false; st.conversation = null; st.signature = ''; },
    };
  }

  it('(1) two turns answered, both unread at open: neither folds, even after the open-time view stamp advances', async () => {
    const s = openSession();
    s.server.viewed_at = T0;
    s.server.tasks = [task('t1', '2026-11-09T09:00:00Z'), task('t2', '2026-11-09T09:30:00Z'), task('t3', '2026-11-09T10:00:00Z')];
    fold(await s.poll()); // open: first render freezes the fold set, posts the view stamp
    const second = await s.poll(); // re-render after the server stamp advanced
    const { recapped, rendered } = fold(second);
    assert.deepEqual(recapped, [], 'unread-at-open turns never fold');
    assert.deepEqual(rendered, ['t1', 't2', 't3']);
  });

  it('(2) a turn read before open folds; the unread one beside it stays expanded', async () => {
    const s = openSession();
    s.server.viewed_at = '2026-11-09T09:10:00Z';
    s.server.tasks = [task('read', '2026-11-09T09:00:00Z'), task('unread', '2026-11-09T09:30:00Z'), task('last', '2026-11-09T10:00:00Z')];
    const { recapped, rendered } = fold(await s.poll());
    assert.deepEqual(recapped, ['read']);
    assert.deepEqual(rendered, ['unread', 'last']);
  });

  it('(3) a turn answered while the page is open stays expanded across re-renders', async () => {
    const s = openSession();
    s.server.viewed_at = T0;
    s.server.tasks = [task('old', '2026-11-08T09:00:00Z'), task('mid', '2026-11-08T09:30:00Z')];
    fold(await s.poll()); // open (old, mid read before T0 => both seen)
    s.server.tasks = [task('old', '2026-11-08T09:00:00Z'), task('mid', '2026-11-08T09:30:00Z'), task('a', '2026-11-09T13:00:00Z'), task('b', '2026-11-09T13:05:00Z')];
    fold(await s.poll());
    s.server.viewed_at = '2026-11-09T13:10:00Z';
    const { recapped, rendered } = fold(await s.poll());
    assert.deepEqual(recapped, ['old'], 'only turns folded at open fold');
    assert.deepEqual(rendered, ['mid', 'a', 'b'], 'the open-time shown turn and the live-answered turns stay expanded as the stamp advances');
  });

  it('(4) re-open after viewing: the previously-unread turn now folds', async () => {
    const s = openSession();
    s.server.viewed_at = T0;
    s.server.tasks = [task('t1', '2026-11-09T09:00:00Z'), task('t2', '2026-11-09T09:30:00Z')];
    fold(await s.poll());
    assert.deepEqual(fold(await s.poll()).recapped, []);
    s.reopen();
    const { recapped, rendered } = fold(await s.poll());
    assert.deepEqual(recapped, ['t1']);
    assert.deepEqual(rendered, ['t2']);
  });

  it('(5) a turn in view at open (read, last) never folds when a newer turn is added and answered live', async () => {
    const s = openSession();
    s.server.viewed_at = '2026-11-09T09:10:00Z';
    s.server.tasks = [task('gone', '2026-11-09T08:00:00Z'), task('shown', '2026-11-09T09:00:00Z')];
    const open = fold(await s.poll());
    assert.deepEqual(open.recapped, ['gone']);
    assert.deepEqual(open.rendered, ['shown']);
    s.server.tasks = [...s.server.tasks, task('live', '2026-11-09T12:00:00Z')];
    const { recapped, rendered } = fold(await s.poll());
    assert.deepEqual(recapped, ['gone'], 'no new fold during the live session');
    assert.deepEqual(rendered, ['shown', 'live'], 'the open-time shown turn stays expanded beside the new one');
  });

  it('(6) the page lands on the newest turn once per open; re-polls never scroll; re-open scrolls again', async () => {
    const s = openSession();
    s.server.tasks = [task('a', '2026-11-09T09:00:00Z'), task('b', '2026-11-09T10:00:00Z')];
    await s.poll();
    assert.deepEqual(s.scrolls, [{ block: 'end' }]);
    assert.match(String(s.margins[0]), /72px/, 'the fixed record footer must not cover the bottom of the newest turn it lands on');
    s.server.tasks = [...s.server.tasks, task('c', '2026-11-09T11:00:00Z')];
    await s.poll();
    assert.equal(s.scrolls.length, 1, 'a live re-render must not move the reader');
    s.reopen();
    await s.poll();
    assert.equal(s.scrolls.length, 2);
  });

  it('showConversation resets the snapshot (a re-open takes a fresh one)', () => {
    const sc = sliceFn(APP_SRC, 'showConversation');
    assert.match(sc, /state\.foldOpenViewedAt = undefined/);
    assert.match(sc, /state\.foldOpen = null/);
    assert.match(sc, /state\.openScrolled = false/);
  });

  it('never-viewed at open (null stamp) counts every turn unread; no snapshot key keeps the legacy default', () => {
    const tasks = [task('a', '2026-11-09T09:00:00Z'), task('b', '2026-11-09T10:00:00Z')];
    assert.deepEqual(fold({ conversation_id: 'x', state: 'done', viewed_at: '2026-11-09T12:00:00Z', fold_viewed_at: null, tasks }).recapped, []);
    assert.deepEqual(fold({ conversation_id: 'x', state: 'done', tasks }).recapped, ['a']);
  });
});
