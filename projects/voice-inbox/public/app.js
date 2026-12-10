'use strict';

/**
 * Voice Inbox PWA client (2026-09-09 redesign, WP-3).
 *
 * Views: Login, List (the answer sheet), Conversation, Triage. The raw event
 * timeline is collapsed into one quiet expandable line per task — not
 * deleted, every event is still there, one tap away (workBlock). The state
 * machine's nine-word vocabulary never renders raw: STATE_TEXT maps it to
 * plain language everywhere a state would otherwise show. Vanilla JS, no
 * build step, no framework, classic script (every top-level function is a
 * global):
 *   - every dynamic string lands via textContent, never raw markup
 *     injection — this is the client's injection boundary;
 *   - the widget renderer switches ONLY on the six fixed kinds and renders
 *     only the listed fields; anything else is a plain "invalid widget" card;
 *   - on visibilitychange → hidden: speechSynthesis cancels and all polling
 *     pauses, but an in-flight recording KEEPS RUNNING (vi-9c17b02e9171) —
 *     if the OS ends the mic anyway, the partial captured so far is kept in
 *     the message, never silently discarded.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const API = '/api/v1';

const LS_TOKEN = 'vi.session_token';
const LS_TENANT = 'vi.tenant_id';
const LS_TODOS = 'vi.todos';

// Cloud-gateway WP-08 (SPEC contracts 8 + 15): the one-tap sign-in link lands
// as `origin/#pass=<P>`.
const PASS_FRAGMENT_RE = /^#pass=([A-Za-z0-9_.-]+)$/; // twin of relay/gateway-protocol.js passFragment() — pinned by gateway-shell.test.ts
const AUTH_OPTIONS_TIMEOUT_MS = 8000; // GET /auth/options gives up here; the Work relay short-polls every 5 s (SPEC contract 8), so a shorter timeout would read every relay boot as unknown

/** Degraded-mode poll cadence (2026-11-04 ws-push wave): this timer runs ONLY
 *  while the WebSocket nudge channel is disconnected (or the page just resumed
 *  from hidden) — it is never an always-on interval. A connected socket
 *  carries no poll at all; the 10-minute silence watchdog below is the only
 *  probe that fires while connected. */
const POLL_MS = 30000;
/** Text `ping` every 25 s keeps the edge path honest; the server (or the
 *  relay DO's auto-response) answers `pong`. */
const WS_KEEPALIVE_MS = 25000;
/** No frame of any kind for 35 s → the socket is dead. */
const WS_DEAD_MS = 35000;
/** Connected AND visible with no NUDGE frame for 10 min → one pollTick probe
 *  (a pong only proves the edge lives, not the home chain behind it). */
const WS_STALE_SILENCE_MS = 600000;
/** vi-ed1d56beebe1 + vi-9c17b02e9171 (2026-09-13): sending is always available,
 *  so the sheet just reminds the operator while a recording runs long. A nudge,
 *  never a stop — the operator decides when done. It fires at 25 minutes and
 *  also at 20 MB captured, which catches a device whose default bitrate is
 *  higher than the ~120 kbps measured baseline. */
const RECORDING_NUDGE_MS = 25 * 60 * 1000;
const RECORDING_NUDGE_BYTES = 20 * 1024 * 1024;
/** Rows never reshuffle under the operator's finger (thread lifecycle,
 *  2026-09-17): a poll re-render waits this long after the last touch, wheel
 *  or scroll, unless the list is scrolled to the top. */
const LIST_IDLE_MS = 2500;
/** The archive view pages 20 at a time via /conversations?offset=
 *  (and &q= when searching) — the design's full-history answer. */
const ARCHIVE_PAGE_SIZE = 20;

const INPUT_KINDS = ['secret', 'text', 'choice', 'oauth', 'file', 'confirm', 'form'];

/** This shell's own version — MUST equal the version inside sw.js's
 *  SHELL_CACHE name (pinned by src/tests/sync-twins.test.ts). Declared on
 *  the SSE connect so the server can replay a `reload` this page missed by
 *  booting from a stale service-worker cache (vi-7790f35108f8). */
// v143: comments on answers — select or tap part of an answer to comment on
// it (voice note optional), review and send the comments as one reply; the
// type-a-reply sheet gains its own record control (annotate-core.js, app.js).
// v146: recording shows a small floating bar above the footer instead of a
// full-screen sheet — the page stays visible and scrollable while recording.
// v148: select-and-mark-as-read (vi-19c1b3e037c7) — the Ready bar's Select
// entry and a Mark-as-read action on the selection bar.
// v149: phone fixes — cap-bar insets + wrapping controls, the steer cycle
// chip on the recording bar, seen-aware earlier-conversation fold.
// v150: pipe tables render again when a row drops its trailing `|`, and
// delimiter-anchored tables extract out of mixed prose/table blocks
// (vi-1523ed6349b3; answer-shapes.js, app.js).
// v151: progress steps carry the full plain-language update — a work-log step
// longer than one line clamps and expands on tap (app.js).
// v152: the reply steer default becomes 'auto' — the assistant picks queue vs
// redirect per reply (2026-10-19); sends carry the shell version so the
// server can tell an operator pick from an old-shell default.
// v155: the Recent list and the open conversation re-validate with If-None-Match, so an unchanged poll downloads nothing (relay speed, app.js).
// v157: durable annotation recordings (IndexedDB), comment validation, reply-sheet send-time steer (app.js).
// v158: annotation recordings — hydrate fix round (M1/M2/M3), single deadline, reaper.
// v159: messages answered together render as one turn (app.js).
// v161: honest dispatch status — status_detail line (app.js).
// v162: hotfix — workBlock's label was a const but WP-B5 appended ' · N messages together' to it, so any batched task crashed the whole conversation render (Loading… forever).
// v163: the unified composer — one compact compose bar for the mic, keyboard,
// photo and file, with several recordings, notes and attachments in one message
// (app.js, styles.css).
// v164: image viewer surface — opaque .imgviewer with pinch/pan/double-tap
// gestures, tappable step screenshots, sw.js cache bump (app.js, styles.css, sw.js).
// v166: Settings & Models page — adaptive master-detail layout (phone: index then
// drill-down with back button; desktop: persistent 232px rail + pane), gear button
// in the topbar, PATCH toggles with optimistic rollback (app.js, styles.css, sw.js).
// v175: restore the per-conversation push notification tag; closeConversationNotifications
// now closes the matching tray card again (vi-d5d46b60498a, sw.js).
// v178: Models settings sections — Free open by default, Paid + Retired
// collapsed, long lists paginate 25 per page (vi-7ba17b9a19f5, sw.js).
// v182: group master knobs on the Free/Paid model sections — tri-state
// select-all per tier (vi-f829d3c382e9, sw.js).
// v183: shell-update-prompt T1 fix — rgba literal replaced with --shadow-strong token (sw.js, styles.css).
// v184: wizard form widget with record button and attach control.
// v187: System surface redesign — openable failures (failure sheet +
//       Investigate), collapsed Activity summary, quiet healthy rows, stats
//       disclosure, unbuilt settings sections parked under one row
//       (vi-d96e3cbcf2e1; app.js, styles.css, sw.js).
// v189: failover worker attribution — each worker hop gets its own heading
//       (cli · model · effort), the switch line says why, the served model is
//       shown, and background free stack progress nests under its own
//       subheading (2026-10-30).
// v190: inline photos visible without taps — a tiered card hoists its photo
//       nodes out of the "Show full answer" disclosure, photo-bearing earlier
//       turns stay expanded in the recap fold, and markerless result-*
//       attachments render as a synthetic photo block at the tail (2026-10-31).
// v191: photos carry captions natively — in tieredCardNodes hoist each photo
//       with its following text up to the next photo/heading; same in the
//       recap fold (2026-11-01; app.js, sw.js).
// v192: photo viewer Share and Save buttons — openImageOverlay top chrome carries Share (navigator.share with fallback) and Save (signed-download reuse; vi-044dda65b5a7).
// v193: a pending ask never folds — a turn carrying a pending input_request renders expanded even when older than the view stamp, so a newer follow-up card can no longer hide a live form behind the earlier-messages bar (vi-63f56f260012; app.js, sw.js).
// v194: dictation bubble toggle row in Health settings — bridge-gated, calls setDictationBubbleEnabled, shows overlay-permission hint on false-when-on return (WP-4-toggle).
// v196: WebSocket push replaces the SSE channel and the always-on 4 s poll — /api/v1/ws nudges (changed/reload), 25 s keepalive, 30 s degraded-only poll, same path on every origin (2026-11-04 ws-push wave; app.js, sw.js).
// v198: App version row in Health settings — bridge-gated, reads BuildConfig.VERSION_NAME via NativeBridge.appVersion() (WP-2).
// v199: Glance answers render as plain language — plainGlanceText strips markdown headings/masks internal ids/drops UTC clock + basis furniture before render (2026-11-03 glance brief; app.js, sw.js).
// v200: plainGlanceText also strips an orphan (unclosed) `**` bold marker — the pair regex cannot match a truncated answer's residue (wave recheck F3; app.js, sw.js).
// v202: composer paste-objects — a paste chips as a text part, tap previews the full text and plays a staged take; split view: clicking the open row closes it (app.js, sw.js, styles.css).
// v203: fix ReferenceError on closeTextPreview + remove duplicate settingsHealthPane (WP-1 paste-object completion).
// v204: model names return to the work log (workProvenanceText + Started/helper-switch lines) (app.js, sw.js).
// v205: glance answers render as ONE work-log line inside the target turn's work log (glance_lines, no separate section) — the line carries the question ('You asked: …') in plain language (app.js, sw.js).
// v207: work log names helper · model · effort in explicit headings again (first hop too, "Took over — …" for later hops, "Background build · …" for free-stack runs); Started line plain (app.js, sw.js).
// v208: helper, model and effort shown as separate labelled parts (Helper: · Model: · Effort:) in work-log headings, background builds and Who worked on this; answer details lead with Helper; zclaude labelled Z-Claude (app.js, sw.js).
// v209: compact headings again (helper · model · effort, no labels); one Background build heading per run with identity lines under it; effort split from the model name for every helper (app.js, sw.js).
// v210: readable model names (Claude · Opus 5.5; aggregators add the maker: Devin · Claude · Fable); Antigravity named as itself (app.js, sw.js).
// v211: Background build heading sits at the parent level, with the helper · model · effort line and the build's progress indented under it; tests follow readable model names (app.js, sw.js).
// v212: the earlier-turn fold follows the mail rule - only turns read before the page opened fold, frozen at open; turns answered or added while open stay expanded; opening lands on the newest turn (app.js, sw.js).
// v213: background builds show the effort they ran at (app.js, sw.js).
// v216: Glance status checks render as one work-log line on the turn they describe (no separate answer card or "Glance answers" block); ids are stripped with their brackets (app.js, sw.js).
// v217: Nested bullet lists render as real sub-bullets instead of raw dashes; non-web links show their text instead of raw link syntax (app.js, sw.js).
// v218: Quota reset times name the day when the reset is not today - "tomorrow HH:MM", short weekday, or "D MMM HH:MM"; same-day stays time-only (app.js, sw.js).
// v230: Google sign-in button on the sign-in sheet (app.js, sw.js).
// v231: Devin on the Models page - its usage allowance shows as a bar like the other assistants', free and paid models split into their own sections even after a failed model-list refresh, and models priced differently per effort show as a price table - column 1 the model (maker over name, pinned left), one column per effort named once in the header, the model's switch as the last column (pinned right), each cell that effort's "$in/$out" price and its toggle (per 1M tokens, keyed once in the Paid header); when the columns do not fit the table swipes sideways and only rows with prices past the edge show a fade + chevron hint; the maker reads in the same grey on every row; a spent allowance is just the full bar, no repeating text line, laid out by styles.css (app.js, sw.js).
// v232: follow-ups v2 - into busy work Send is a split button (Send / Send after / Redirect now / Ask), a waiting follow-up is one compact line, each follow-up shows one status, an automatic redirect counts down with Undo, Ask answers sit under the question with a work-log marker; tap a follow-up for its options; the composer names its target conversation on its own line when that conversation is not already on screen (app.js, sw.js).
// v237: prices in the Models page price grid read "$in / $out" with thin no-break spaces around the slash - the two numbers never jam together or wrap mid-price on a phone (app.js, sw.js).
// v243: the browser-notification banner subscribes web push only on a direct origin — a relay or unknown origin grants the permission only, per the gateway contract (app.js, sw.js).
// v246: the About pane download link re-points to VoiceInbox-2.0.2 (app.js, sw.js).
// v247: Settings and About open instantly (each section fills as its data arrives, never blocking the page) and a one-tap profile chip in the top bar inside the app and the About pane download link re-points to VoiceInbox-2.0.3 (app.js, styles.css, sw.js).
// v248: on the phone app the sign-in screen leads with "Sign in with Google"; the pairing code sits behind "Use a pairing code instead" (app.js, sw.js).
// v249: after a wrong or failed pairing code on the phone app, the sign-in screen reopens with the code field showing; the About download link points to VoiceInbox-2.0.4.apk (launcher profile shortcuts).
// v308: every finished turn shows one timing line under its answer - asked at, replied at, and how long the turn ran in all (plus "waiting to start" when the queue hold reached a minute), a cancelled or failed turn says so with its span, and each shared part card carries the moment it landed; tapping the line opens a timeline sheet with the whole story on one card - asked, queued, routed, work started, each part as it landed, replied, with the gaps between (app.js, sw.js).
// v310: a microphone that switches off inside the recording's first second now counts as not started even when the browser hands back a few kilobytes of container data - the one automatic retry, the plain message and the automatic report now really fire in a real browser - and a stop or discard during the retry is honoured, a discard inside the first second is silent (app.js, sw.js).
// v311: when the browser refuses the second attempt at the microphone late, the take still ends as "the microphone did not start" with its report instead of being kept as a recording, and a second attempt abandoned by a stop or a discard can no longer touch the next recording (app.js, sw.js).
// v312: the composer model chip in an existing conversation now arms a one-shot pick for the next message only - nothing is PUT and no conversation default is written, and Auto clears an older standing default through the endpoint (app.js, sw.js).
// v313: a message sent right after Auto cleared an older model default now waits for that clear to finish, so the turn can no longer run on the old default - a failed clear never holds the message back, and a pick chosen just before sending survives (app.js, sw.js).
// v314: a first-ever open no longer offers an update that is not there, and a plain desktop browser reloads itself onto a new version when nothing is in progress — the Android wrapper keeps the ask-first bar (app.js, sw.js).
// v315: on a page whose first load had no controller, refusing the first activation now records the page as controlled, so a later controllerchange in that same page lands as a real update instead of being refused too (app.js, sw.js).
// v316: only a widget that can hold an answer counts as work in flight, so the out-of-date card's own "Refresh the app" button no longer waits forever, and typed text anywhere on screen (a note in the dock, a search, a pairing code) now holds the reload like a draft (app.js, sw.js).
// v317: the model picker groups very large model catalogs by provider/type before listing models, and a helper or model with no further real choice is selected immediately instead of hiding behind a lone Auto row (app.js, sw.js).
// v318: choosing a model no longer closes the composer underneath the picker; the draft and the armed one-message pick stay in place when the picker closes, and long model/category lists scroll instead of running off the screen; when catalog rows are switched off in Settings, the picker says so instead of leaving missing families unexplained (app.js, sw.js, styles.css).
// v319: Fusion is one picker category with its lead-model families as subheadings inside, and the picker's sheet explicitly allows vertical panning so long catalogs scroll on touch devices (app.js, sw.js, styles.css).
// v320: the phone app keeps the operator's place - going back to the thread list, the archive or a note list lands where it was left, and the update bar's Refresh (or any reload) comes back on the same page and scroll place instead of the top of the list (app.js, sw.js).
// v321: the phone app's place-keeping is sturdier - a reload from the bottom of a conversation comes back on the newest turn even if the page got shorter, the desktop split reloads as before, Settings and the Notes/Ask tabs remember their scroll place, and signing out forgets it (app.js, sw.js).
// v322: a button or a form on an answer now sends its request as the next turn of that conversation; it used to be marked as feedback, so the assistant investigated instead of doing the work (app.js, sw.js).
// v323: conversations can be forked and renamed, a fork shows where it came from, and stopping a delayed conversation cancels it and clears overdue scheduled follow-ups (built on Windows, merged 2026-12-09) (app.js, sw.js).
const SHELL_VERSION = 'v323';
/** WP-5 recap pagination: folded earlier turns render in pages of this size. */
const RECAP_PAGE = 10;

/** WP-5 §9: cap on the post-send wait for routing to settle. */
const ROUTE_WAIT_MS = 90000;
/** A recording shorter than this is a mis-tap, not a real capture (AI-223:
 *  raised from 400 to 1000 after two sub-second taps became stuck
 *  "Not placed yet" rows instead of being rejected up front). */
const MIN_CAPTURE_MS = 1000;
/** Terminal task states — a conversation in one of these is finished. */
const TERMINAL_STATES = ['done', 'failed', 'cancelled', 'transcribe_failed'];

/**
 * Fixed per-kind timeline fallback strings (§5 rendering rule). Owned by
 * src/contracts.ts `EVENT_FALLBACK` — this copy must stay verbatim-identical;
 * contracts.ts is TS and the PWA has no build step, so the client carries the
 * one duplicate. (Sync note in the project brain.)
 */
const EVENT_FALLBACK = {
  'task.received': 'Task received',
  'task.routed': 'Task routed to a topic',
  'task.progress': 'Progress update',
  'task.input_needed': 'Waiting for your input',
  'task.input_received': 'Your input was received',
  'task.result_ready': 'Result ready',
  'task.completed': 'Task completed',
  'task.failed': 'Task failed',
  'task.cancelled': 'Task cancelled',
  'task.rerouted': 'Task rerouted to another topic',
  'task.transcribed': 'Voice transcribed',
};

// ---------------------------------------------------------------------------
// Tiny DOM helpers — text only, never HTML
// ---------------------------------------------------------------------------

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'style' && v !== null && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Move keyboard focus to the new view's heading (or back button) after a
 * view transition. `replaceChildren` destroys whatever held focus, dropping
 * it to <body>; keyboard users then have no predictable focus target.
 * Deferred one frame so the fresh DOM has settled; `tabindex="-1"` is set on
 * non-focusable heading elements so .focus() actually lands on them.
 */
function focusViewHeading() {
  requestAnimationFrame(() => {
    const heading = document.querySelector('.topbar-title, .title, .back');
    if (heading) {
      if (heading.tabIndex < 0) heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    } else {
      viewRoot()?.focus({ preventScroll: true });
    }
  });
}

/**
 * SVG namespace helper. `h()` uses createElement, which puts an <svg> in the
 * HTML namespace where it parses but renders NOTHING — silently. Every icon
 * in this client is inline SVG, so it goes through here.
 */
function svgEl(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children.flat(Infinity)) if (c) el.append(c);
  return el;
}

/** The mic mark that prefixes every spoken turn. `tone` is always
 *  'currentColor'; the optional `cls` (a tone-* class, styles.css theme
 *  helpers) picks the colour, so an OS light/dark flip repaints it. */
function micMark(size, tone, topOffset, cls) {
  const svg = svgEl('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: tone, 'stroke-width': '2', 'stroke-linecap': 'round',
    'aria-hidden': 'true', class: cls,
  },
    svgEl('rect', { x: '9', y: '2', width: '6', height: '11', rx: '3' }),
    svgEl('path', { d: 'M5 11a7 7 0 0 0 14 0' }),
    svgEl('path', { d: 'M12 18v4' }));
  // CSSOM property API, not a style attribute (default-src 'self' CSP — same
  // precedent as copyAnswerText's legacyCopy textarea): a `style` attribute
  // here is silently dropped, which left this icon with no flex-shrink
  // protection — invisible (~2px sliver) next to any long flex sibling, e.g.
  // the earlier-messages recap row.
  svg.style.marginTop = topOffset + 'px';
  svg.style.flex = 'none';
  return svg;
}

/** The skill mark (schema v17, 2026-09-21): a bolt that prefixes the
 *  invocation turn of a skill-deliverable conversation — same construction
 *  and styling contract as micMark (24 viewBox, stroke currentColor, tone-*
 *  class via `cls`, flex-shrink protection). */
function skillMark(size, tone, topOffset, cls) {
  const svg = svgEl('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: tone, 'stroke-width': '2', 'stroke-linecap': 'round',
    'stroke-linejoin': 'round', 'aria-hidden': 'true', class: cls,
  }, svgEl('path', { d: 'M13 2 L4 14 h6 l-1 8 9-12 h-6 z' }));
  svg.style.marginTop = topOffset + 'px';
  svg.style.flex = 'none';
  return svg;
}

/** Picks the glyph a turn's SOURCE renders: spoken turns keep the mic mark,
 *  typed turns the keyboard, skill deliverables the bolt. Unknown/NULL
 *  (legacy rows written before `source` reached the summary row) fail open
 *  to the mic mark — the glyph every pre-v17 row always showed. */
function sourceMark(taskOrConv, size, tone, topOffset, cls) {
  const source = taskOrConv && taskOrConv.source;
  if (source === 'text') return keyboardIcon(size, tone);
  if (source === 'skill') return skillMark(size, tone, topOffset, cls);
  return micMark(size, tone, topOffset, cls);
}

/** `d` is the chevron path: 'M15 18l-6-6 6-6' back, 'M9 6l6 6-6 6' disclosure. */
function chevron(size, tone, d, cls) {
  return svgEl('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: tone,
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true', class: cls,
  }, svgEl('path', { d }));
}

/**
 * The icon-button pass (2026-09-10): every relatable-glyph icon below shares
 * the mic/chevron construction above (24x24 viewBox, stroke-width 2, round
 * caps/joins, aria-hidden). `tone` is a CSS colour; callers pass
 * 'currentColor' so the glyph always matches whatever colour the button's
 * own class resolves `color` to (accent/quiet/dim/faint), rather than each
 * call site having to look up the right token by hand.
 */
function strokeIcon(size, tone, paths) {
  return svgEl('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: tone,
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }, paths.map((d) => svgEl('path', { d })));
}

/** Keyboard — the typing actions ("Type it" / "Type instead"). */
function keyboardIcon(size, tone) {
  return svgEl('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: tone,
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  },
    svgEl('rect', { x: '2', y: '6', width: '20', height: '12', rx: '2' }),
    svgEl('path', { d: 'M6 10h.01M10 10h.01M14 10h.01M18 10h.01' }),
    svgEl('path', { d: 'M7 14h10' }));
}

/**
 * Paper plane — the generic "send" glyph (never the Telegram wordmark/logo).
 * Shared by every "send answer"/"send" submit: they are the same action
 * idiom, so one glyph family reads as one system.
 */
function planeIcon(size, tone) {
  return strokeIcon(size, tone, ['M22 2L11 13', 'M22 2L15 22L11 13L2 9L22 2Z']);
}

/** Door with an outward arrow — sign out. */
function exitIcon(size, tone) {
  return strokeIcon(size, tone, ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'M16 17l5-5-5-5', 'M21 12H9']);
}

/** A simple speedometer/activity glyph — the system status nav entry. */
function gaugeIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M12 12l4-4', 'M12 8v1', 'M16 12h1', 'M12 16v-1', 'M8 12h-1',
  ]);
}

/** An open book — the knowledge-base view's nav entry (vi-19787afc4b2e). */
function bookIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2z',
    'M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7z',
  ]);
}

/** A magnifier — the search affordance on the list topbar. */
function searchIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z',
    'M21 21l-4.35-4.35',
  ]);
}

/** A filled square — "stop", matching the app's other solid glyphs (the mic
 *  core, the halo-stop). */
function stopIcon(size, tone) {
  return svgEl('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
    svgEl('rect', { x: '6', y: '6', width: '12', height: '12', rx: '2', fill: tone }));
}

/** A filled triangle — "play the original recording", same solid-glyph idiom
 *  as stopIcon. */
function playIcon(size, tone) {
  return svgEl('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
    svgEl('path', { d: 'M7 5v14l12-7z', fill: tone }));
}

/** Checkmark — confirm / done. */
function checkIcon(size, tone) {
  return strokeIcon(size, tone, ['M20 6L9 17l-5-5']);
}

/** Check inside a circle — "acknowledge this conversation" (waiting-band
 *  cleanup, 2026-09-23): distinct from Select's bare checkmark. */
function ackIcon(size, tone) {
  return strokeIcon(size, tone, ['M22 11.08V12a10 10 0 1 1-5.93-9.14', 'M22 4L12 14.01l-3-3']);
}

/** X — cancel / decline. */
function crossIcon(size, tone) {
  return strokeIcon(size, tone, ['M18 6L6 18', 'M6 6l12 12']);
}

/** Two overlapping rounded rects — "copy this text" (strokeIcon idiom). */
function copyIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M9 11a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2z',
    'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
  ]);
}

/** Circle with a plus — the row's "created" time chip. */
function createdIcon(size, tone) {
  return strokeIcon(size, tone, ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 8v8', 'M8 12h8']);
}

/** Clock face — the row's "last updated" time chip. */
function updatedIcon(size, tone) {
  return strokeIcon(size, tone, ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7v5l3.5 2']);
}

/** Trash can — discarding a capture (destructive: the recording is gone). */
function trashIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M3 6h18',
    'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
    'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
    'M10 11v6',
    'M14 11v6',
  ]);
}

/** Arrow into a tray — uploading a file answer. */
function uploadIcon(size, tone) {
  return strokeIcon(size, tone, ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12']);
}

/** Arrow down into a tray — downloading / saving a file. */
function downloadIcon(size, tone) {
  return strokeIcon(size, tone, ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3']);
}

/** A box with an arrow leaving it — an external link (the OAuth continue action). */
function externalLinkIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
    'M15 3h6v6',
    'M10 14L21 3',
  ]);
}

/** Four corner arrows pointing outward — "grow this to fill the screen"
 *  (the live pane's Take over action). */
function expandIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7',
  ]);
}

/** Three nodes joined by two lines — "share", distinct from the upload-tray
 *  glyph (already claimed for file-answer uploads) and from externalLinkIcon. */
function shareIcon(size, tone) {
  return svgEl('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: tone,
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  },
    svgEl('circle', { cx: '18', cy: '5', r: '3' }),
    svgEl('circle', { cx: '6', cy: '12', r: '3' }),
    svgEl('circle', { cx: '18', cy: '19', r: '3' }),
    svgEl('path', { d: 'M8.59 13.51L15.42 17.49' }),
    svgEl('path', { d: 'M15.41 6.51L8.59 10.49' }));
}

/** Picture — image attachments (extension-based chip/turn glyphs). */
function imageIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
    'M8.5 11a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z',
    'M21 15l-5-5L5 21',
  ]);
}

/** Document — every non-image, non-audio attachment. */
function docIcon(size, tone) {
  return strokeIcon(size, tone, ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6']);
}

/** A flag — "give feedback" on a message or conversation (2026-09-16). */
function flagIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z',
    'M4 22v-7',
  ]);
}

/** A terminal window (frame + `>_` prompt) — the Commands palette entry and
 *  its sheet rows (W4, 2026-09-27): system actions, never a brand wordmark. */
function commandIcon(size, tone) {
  return strokeIcon(size, tone, ['M3 5h18v14H3z M7 9l4 4-4 4 M13 17h6']);
}

/** A gear — the settings nav entry. Retired 2026-10-29: the topbar gear was
 *  absorbed by the one System control (unified System surface); settings is
 *  reached from the surface's Settings section. Kept only as documentation of
 *  the glyph — no callers. */
function settingsIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M12 15.5a3.5 3.5 0 0 1 0-7 3.5 3.5 0 0 1 0 7z',
    'M12 2v4m0 12v4M4.2 4.2l2.8 2.8M17 17l2.8 2.8',
  ]);
}

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'];
const AUDIO_EXTENSIONS = ['webm', 'mp3', 'wav', 'm4a', 'ogg', 'oga', 'aac', 'flac'];

function attachmentExtension(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}

function attachmentGlyph(name) {
  const ext = attachmentExtension(name);
  if (IMAGE_EXTENSIONS.includes(ext)) return imageIcon(14, 'currentColor');
  if (AUDIO_EXTENSIONS.includes(ext)) return micMark(14, 'currentColor', 0);
  return docIcon(14, 'currentColor');
}

/**
 * Staged attachments for one composer sheet (task attachments, 2026-09-13):
 * a hidden multi-file input pair (media + files), the chip row that mirrors
 * them, and the two buttons that drive each. Files stage client-side only —
 * nothing uploads until the sheet's own send runs.
 *
 * `opts.onAdd(accepted)` hands the accepted Files to the caller instead of the
 * internal chip row: the composer keeps ONE ordered parts row (voice, notes and
 * files interleaved), while the feedback sheet keeps the chips-row form.
 */
function makeAttachmentStaging(initialFiles, opts) {
  const o = opts || {};
  const mediaInput = h('input', { type: 'file', multiple: true, hidden: true, accept: 'image/*,video/*', 'aria-hidden': 'true' });
  const fileInput = h('input', { type: 'file', multiple: true, hidden: true, 'aria-hidden': 'true' });
  const chips = h('div', { class: 'attach-chips' });
  let files = initialFiles ? initialFiles.slice() : [];
  function renderChips() {
    chips.replaceChildren(...files.map((f, i) =>
      h('span', { class: 'attach-chip' },
        attachmentGlyph(f.name),
        h('span', { class: 'attach-chip-name clamp1' }, f.name),
        h('span', { class: 'meta' }, fmtBytes(f.size)),
        h('button', {
          class: 'attach-chip-remove', type: 'button',
          'aria-label': 'Remove ' + f.name, title: 'Remove',
          onclick: () => { files.splice(i, 1); renderChips(); },
        }, crossIcon(12, 'currentColor')))));
  }
  /** Readability preflight: read the first and last byte so a picked File the
   *  WebView cannot actually read fails here, not later inside fetch(FormData). */
  async function probeAttachment(f) {
    try {
      if (!f.size) return { ok: false, empty: true, name: 'Empty' };
      await f.slice(0, 1).arrayBuffer();
      if (f.size > 1) await f.slice(f.size - 1).arrayBuffer();
      return { ok: true };
    } catch (err) {
      return { ok: false, name: (err && err.name) || 'Error' };
    }
  }
  async function addFiles(list) {
    const accepted = [];
    for (const f of list) {
      const res = await probeAttachment(f);
      const ext = attachmentExtension(f.name);
      let staged = f;
      if (res.ok && f.size <= 26214400) {
        // Materialize: a lazily-read content:// File can be unreadable by the
        // time fetch() streams it, so hold a fully in-memory copy instead.
        try {
          const buf = await f.arrayBuffer();
          staged = new File([buf], f.name, { type: f.type, lastModified: f.lastModified });
        } catch (err) {
          res.ok = false;
          res.name = (err && err.name) || 'Error';
        }
      }
      if (res.ok) {
        accepted.push(staged);
        clientLog('attach staged size=' + f.size + ' type=' + (f.type || 'unknown') + ' ext=' + ext, 'info');
      } else {
        clientLogFailure((res.empty ? 'attach empty' : 'attach unreadable ' + res.name) +
          ' size=' + f.size + ' type=' + (f.type || 'unknown') + ' ext=' + ext);
        showNotice('Could not read ' + f.name + ' — pick it again, or save it to your phone first and choose the saved copy.');
      }
    }
    if (o.onAdd) { if (accepted.length) o.onAdd(accepted); return; }
    files.push(...accepted);
    renderChips();
  }
  function onPicked(input) {
    const list = Array.from(input.files || []);
    input.value = '';
    addFiles(list);
  }
  mediaInput.addEventListener('change', () => onPicked(mediaInput));
  fileInput.addEventListener('change', () => onPicked(fileInput));
  renderChips();
  return {
    row: h('div', { class: 'attach-staging' }, mediaInput, fileInput, chips),
    mediaButton: h('button', {
      class: 'act act-quiet icon-btn', type: 'button',
      'aria-label': 'Attach photos or videos', title: 'Attach photos or videos',
      onclick: () => mediaInput.click(),
    }, imageIcon(18, 'currentColor')),
    fileButton: h('button', {
      class: 'act act-quiet icon-btn', type: 'button',
      'aria-label': 'Attach files', title: 'Attach files',
      onclick: () => fileInput.click(),
    }, docIcon(18, 'currentColor')),
    openMediaPicker: () => mediaInput.click(),
    openFilePicker: () => fileInput.click(),
    files: () => files.slice(),
  };
}

/**
 * One turn's attachments: a chip per entry of task.attachments
 * ({name, bytes}). On tap the two kinds split (tt-e9575663f7da): image
 * attachments are fetched with the bearer header — a plain img/src cannot
 * carry it — into a blob URL and opened in the preview overlay; every other
 * attachment mints a short-lived signed download URL from the server and
 * navigates to it, so the browser's own downloader saves the file (the
 * server's Content-Disposition names it).
 */
function attachmentsRow(task) {
  const row = h('div', { class: 'turn-assistant attach-row' });
  for (const a of task.attachments || []) {
    row.append(h('button', {
      class: 'attach-chip', type: 'button',
      'aria-label': 'Open attachment ' + a.name, title: a.name + ' · ' + fmtBytes(a.bytes),
      onclick: () => openAttachment(task.task_id, a.name),
    },
      attachmentGlyph(a.name),
      h('span', { class: 'attach-chip-name clamp1' }, a.name),
      h('span', { class: 'meta' }, fmtBytes(a.bytes))));
  }
  return row;
}

async function downloadAttachment(taskId, name) {
  const headers = {};
  const token = getToken();
  if (token) headers['Authorization'] = 'Bearer ' + token;
  let res;
  try {
    res = await fetch(API + '/tasks/' + encodeURIComponent(taskId) + '/attachments/' + encodeURIComponent(name) + '/download', { method: 'POST', headers });
  } catch {
    clientLogFailure('download failed');
    showNotice('Could not prepare the download — try again.');
    return false;
  }
  if (res.status === 401) { clearSession(); showLogin('Your session expired. Sign in again.'); return false; }
  if (!res.ok) { clientLogFailure('download failed'); showNotice('Could not prepare the download — try again.'); return false; }
  const body = await res.json();
  const a = h('a', { href: API + '/download/' + encodeURIComponent(body.token) });
  document.body.append(a);
  a.click();
  a.remove();
  return true;
}

async function openAttachment(taskId, name) {
  const headers = {};
  const token = getToken();
  if (token) headers['Authorization'] = 'Bearer ' + token;

  if (IMAGE_EXTENSIONS.includes(attachmentExtension(name))) {
    let res;
    try {
      res = await fetch(API + '/tasks/' + encodeURIComponent(taskId) + '/attachments/' + encodeURIComponent(name), { headers });
    } catch {
      clientLogFailure('download failed');
      showNotice('Could not fetch the attachment — check your connection and try again.');
      return;
    }
    if (res.status === 401) { clearSession(); showLogin('Your session expired. Sign in again.'); return; }
    if (!res.ok) { clientLogFailure('download failed'); showNotice('The attachment could not be loaded.'); return; }
    const url = URL.createObjectURL(await res.blob());
    openImageOverlay(url, name, taskId);
    return;
  }

  // Non-image: no blob fetch. Mint a short-lived signed download URL, then
  // navigate to it — the browser's own downloader saves the file, named by
  // the server's Content-Disposition (tt-e9575663f7da).
  return downloadAttachment(taskId, name);
}

/** Zoom about a stage-space point — pure math, no DOM, no state.
 *  Returns the new { scale, tx, ty } BEFORE clamping; the caller applies
 *  viewerClamp next.  scale is clamped to [1, 6]; at exactly 1x the
 *  transform resets to centre (tx=0, ty=0). */
function viewerZoomAt(scale, tx, ty, stageW, stageH, nextScale, px, py) {
  const s = Math.min(6, Math.max(1, nextScale));
  const cx = stageW / 2, cy = stageH / 2;
  const ox = px - cx, oy = py - cy;
  const k = s / scale;
  let ntx = ox - k * (ox - tx);
  let nty = oy - k * (oy - ty);
  if (s === 1) { ntx = 0; nty = 0; }
  return { scale: s, tx: ntx, ty: nty };
}

/** Clamp the pan offset so the (scaled) image never leaves the stage frame.
 *  At 100% scale a smaller image is centred (tx=0, ty=0). */
function viewerClamp(scale, tx, ty, stageW, stageH, baseW, baseH) {
  const w = baseW * scale, h = baseH * scale;
  const maxX = Math.max(0, (w - stageW) / 2);
  const maxY = Math.max(0, (h - stageH) / 2);
  return {
    tx: Math.min(maxX, Math.max(-maxX, tx)),
    ty: Math.min(maxY, Math.max(-maxY, ty))
  };
}

/** Dedicated image viewer (WP-1, 2026-10-24): fully opaque ground, fitted
 *  and centred image, chrome that fades, pinch/pan/double-tap/drag-down
 *  gestures ported from the working prototype.  Blob lifecycle unchanged —
 *  the caller revokes the object URL on close. */
function openImageOverlay(url, name, taskId) {
  let scale = 1, tx = 0, ty = 0;
  let baseW = 0, baseH = 0;
  const pointers = new Map();
  let gesture = null;        // { kind:'pan'|'pinch'|'swipe', ... }
  let lastTap = 0;
  let lastTapPoint = { x: 0, y: 0 };
  let chromeTimer = null;
  let closing = false;

  const overlay = h('div', {
    class: 'imgviewer', hidden: true,
    role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Image preview: ' + name, tabindex: '-1',
  });
  const titleEl = h('span', { class: 'imgviewer-title', title: name }, name);
  const shareBtn = h('button', {
    class: 'icon-btn imgviewer-btn-share', type: 'button',
    'aria-label': 'Share image', title: 'Share',
    onclick: doShare,
  }, shareIcon(18, 'currentColor'));
  const saveBtn = h('button', {
    class: 'icon-btn imgviewer-btn-save', type: 'button',
    'aria-label': 'Save image', title: 'Save',
    onclick: doSave,
  }, downloadIcon(18, 'currentColor'));
  const closeBtn = h('button', {
    class: 'icon-btn imgviewer-btn-close', type: 'button',
    'aria-label': 'Close image', title: 'Close',
    onclick: closeViewer,
  }, crossIcon(18, 'currentColor'));
  const topChrome = h('div', { class: 'imgviewer-chrome imgviewer-chrome-top' }, titleEl, shareBtn, saveBtn, closeBtn);
  const metaEl = h('span', { class: 'imgviewer-meta' }, '100%');
  const bottomChrome = h('div', { class: 'imgviewer-chrome imgviewer-chrome-bottom' }, metaEl);
  const stage = h('div', { class: 'imgviewer-stage' });
  const frame = h('div', { class: 'imgviewer-frame' });
  const img = h('img', { class: 'imgviewer-img', src: url, alt: name });
  frame.append(img);
  stage.append(frame);
  overlay.append(topChrome, stage, bottomChrome);

  function fallbackDownload() {
    const a = h('a', { href: url, download: name || 'photo.jpg' });
    document.body.append(a);
    a.click();
    a.remove();
  }

  async function doShare() {
    try {
      const res = await fetch(url);
      const blob = await res.blob();
      const ext = attachmentExtension(name);
      const mime = blob.type || (ext === 'png' ? 'image/png' : 'image/jpeg');
      const file = new File([blob], name || 'photo.jpg', { type: mime });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: name || 'Photo',
        });
        return;
      }
      if (navigator.share) {
        await navigator.share({
          files: [file],
          title: name || 'Photo',
        });
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
    fallbackDownload();
  }

  async function doSave() {
    if (taskId) {
      const ok = await downloadAttachment(taskId, name);
      if (ok) return;
    }
    fallbackDownload();
  }

  function apply(anim) {
    frame.classList.toggle('imgviewer-frame-animating', !!anim);
    frame.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
    metaEl.textContent = Math.round(scale * 100) + '%';
  }

  function layout() {
    frame.style.transform = 'none';
    const r = img.getBoundingClientRect();
    baseW = r.width || 1;
    baseH = r.height || 1;
    frame.style.transformOrigin = '50% 50%';
    frame.style.transform = 'translate(0px,0px) scale(1)';
  }

  function closeViewer() {
    if (closing) return;
    closing = true;
    frame.classList.add('imgviewer-frame-animating');
    const dy = Math.max(stage.clientHeight * 0.6, 200);
    frame.style.transform = 'translate(0px,' + dy + 'px) scale(' + (scale * 0.9) + ')';
    overlay.style.transition = 'opacity 160ms ease';
    overlay.style.opacity = '0';
    setTimeout(() => {
      overlay.remove();
      URL.revokeObjectURL(url);
      document.removeEventListener('keydown', escHandler);
      overlay.style.opacity = '';
      overlay.style.transition = '';
      frame.classList.remove('imgviewer-frame-animating');
      scale = 1; tx = 0; ty = 0;
    }, 170);
  }

  const escHandler = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); closeViewer(); } };

  function doZoom(nextScale, px, py) {
    const r = viewerZoomAt(scale, tx, ty, stage.clientWidth, stage.clientHeight, nextScale, px, py);
    scale = r.scale;
    const c = viewerClamp(scale, r.tx, r.ty, stage.clientWidth, stage.clientHeight, baseW, baseH);
    tx = c.tx; ty = c.ty;
    apply(false);
  }

  function tapToggleChrome() {
    const now = Date.now();
    if (now - lastTap < 260) {
      lastTap = 0;
      doZoom(scale > 1.05 ? 1 : 2.6, lastTapPoint.x, lastTapPoint.y);
      return;
    }
    lastTap = now;
    overlay.classList.toggle('imgviewer-chrome-hidden');
    clearTimeout(chromeTimer);
    if (!overlay.classList.contains('imgviewer-chrome-hidden')) {
      chromeTimer = setTimeout(() => overlay.classList.add('imgviewer-chrome-hidden'), 2600);
    }
  }

  stage.addEventListener('pointerdown', (e) => {
    if (overlay.hidden) return;
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    frame.classList.remove('imgviewer-frame-animating');
    lastTapPoint = { x: e.clientX, y: e.clientY };

    if (pointers.size === 1) {
      gesture = { kind: scale > 1 ? 'pan' : 'swipe', x0: e.clientX, y0: e.clientY, tx0: tx, ty0: ty, moved: false };
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      gesture = {
        kind: 'pinch',
        d0: Math.hypot(a.x - b.x, a.y - b.y),
        s0: scale,
        mid0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        tx0: tx, ty0: ty, moved: true
      };
    }
  });

  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!gesture) return;

    if (gesture.kind === 'pinch' && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const next = gesture.s0 * (d / Math.max(1, gesture.d0));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const rect = stage.getBoundingClientRect();
      doZoom(next, mid.x - rect.left, mid.y - rect.top);
      tx += mid.x - gesture.mid0.x;
      ty += mid.y - gesture.mid0.y;
      gesture.mid0 = mid;
      const c = viewerClamp(scale, tx, ty, stage.clientWidth, stage.clientHeight, baseW, baseH);
      tx = c.tx; ty = c.ty;
      apply(false);
      return;
    }

    const dx = e.clientX - gesture.x0;
    const dy = e.clientY - gesture.y0;
    if (Math.abs(dx) + Math.abs(dy) > 6) gesture.moved = true;

    if (gesture.kind === 'pan') {
      tx = gesture.tx0 + dx;
      ty = gesture.ty0 + dy;
      const c = viewerClamp(scale, tx, ty, stage.clientWidth, stage.clientHeight, baseW, baseH);
      tx = c.tx; ty = c.ty;
      apply(false);
    } else if (gesture.kind === 'swipe') {
      if (dy > 0) {
        ty = dy;
        frame.style.opacity = String(Math.max(0.35, 1 - dy / (stage.clientHeight * 0.8)));
        frame.style.transform = 'translate(0px,' + ty + 'px) scale(1)';
      }
    }
  });

  function endPointer(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (!gesture) return;

    if (pointers.size === 0) {
      const g = gesture;
      gesture = null;

      if (g.kind === 'swipe') {
        if (ty > 110) { closeViewer(); return; }
        frame.style.opacity = '';
        frame.classList.add('imgviewer-frame-animating');
        tx = 0; ty = 0;
        apply(true);
        if (!g.moved) tapToggleChrome();
        return;
      }

      if (g.kind === 'pinch') {
        if (scale <= 1.02) { scale = 1; tx = 0; ty = 0; }
        const c = viewerClamp(scale, tx, ty, stage.clientWidth, stage.clientHeight, baseW, baseH);
        tx = c.tx; ty = c.ty;
        apply(true);
        return;
      }

      if (g.kind === 'pan' && !g.moved) tapToggleChrome();
    }
  }
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  stage.addEventListener('wheel', (e) => {
    if (overlay.hidden) return;
    e.preventDefault();
    const rect = stage.getBoundingClientRect();
    doZoom(scale * Math.exp(-e.deltaY * 0.0018), e.clientX - rect.left, e.clientY - rect.top);
  }, { passive: false });

  window.addEventListener('resize', () => {
    if (overlay.hidden) return;
    const s = scale;
    layout();
    scale = s;
    const c = viewerClamp(scale, tx, ty, stage.clientWidth, stage.clientHeight, baseW, baseH);
    tx = c.tx; ty = c.ty;
    apply(false);
  });

  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeViewer(); });

  document.addEventListener('keydown', escHandler);
  document.body.append(overlay);
  overlay.hidden = false;
  overlay.classList.remove('imgviewer-chrome-hidden');
  requestAnimationFrame(() => { layout(); apply(false); });
  overlay.focus();
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  view: null,              // 'login' | 'list' | 'conversation' | 'triage' | 'system' | 'archive' | 'kb'
  conversations: [],       // the last GET /conversations payload
  conversationId: null,    // the open conversation, in the conversation view
  foldOpen: null,          // { ids } fold set frozen at the first render of an open
  openScrolled: false,     // the land-on-newest scroll ran for this open
  foldOpenViewedAt: undefined, // viewed_at snapshot at page open (fold boundary); undefined = not taken
  conversation: null,      // its last GET /conversations/:id payload
  signature: '',           // the last rendered payload's signature (E14)
  listSignature: '',       // the list payload's render guard — separate from
                           // state.signature because the desktop split refreshes
                           // list and conversation in the same poll tick
  glanceAutoOpened: new Set(), // Glance line ids already auto-opened once (Q6)
  glanceBaseline: new Map(),   // task_id -> Set of glance line ids present at this page's first render of it (Q6)
  expanded: new Set(),     // task_ids whose working block is open
  expandedRecaps: new Set(), // conversation_ids whose earlier-turns recap is open
  recapPaging: new Map(),    // convId -> { mode: 'tail' | 'head', shown: number } (recap pagination)
  expandedTurns: new Set(),  // task_ids whose earlier full turn content is open
  collapsedTurns: new Set(), // task_ids explicitly closed by the operator (win over auto-open)
  expandedSteps: new Set(), // 'taskId:eventIndex' keys whose long routed/rerouted reason is expanded
  expandedAnswers: new Set(), // task_ids whose full tiered answer is open
  expandedOriginals: new Set(), // task_ids whose "Your exact words" disclosure is open
  choice: new Map(),       // request_id -> the option selected but not yet sent
  capture: null,           // the live recording, see E19
  composer: null,          // the open composer: { conv, continuesTaskId, feedback, items,
                           // steer, steerPicked, confirmed, sendAfterStop }, see openComposer
  awaitRoute: null,        // { taskId, startedAt } — the WP-5 §9 auto-navigate

  total: 0,                // total conversations (GET /conversations `total`, vi-19787afc4b2e) — > payload length means depth history exists
  archive: null,           // the archive view's page state: { rows, total, loading, error, q }
  selected: null,          // a Set of conversation ids while selection mode is on — any row, any band (a row's long-press "Select", the Failed bar's Select, or the Ready bar's select-the-ready entry)
  kb: null,                // the knowledge-base payload (GET /kb, loaded once per app session)
  kbError: null,           // its last load error, for the retry state
  settingsModels: null,    // GET /settings/models payload (WP3)
  settingsError: null,     // last settings load error, for the retry state
  settingsOpen: new Set(),  // CLI ids whose metadata block is expanded (WP3)
  settingsSectionOpen: new Map(), // "<cliId>:<section>" → explicit operator open/closed choice (brief 03)
  settingsSectionPage: new Map(), // "<cliId>:<section>" → zero-based model page (brief 03)
  settingsSubview: 'index', // 'index' | 'models' | 'voice' | 'notifications' | etc (mobile drill-down)
   settingsQuery: '',       // search input value
  settingsOnlyOff: false,  // "only switched off" filter active
  settingsFacets: { assistant: new Set(), family: new Set(), provider: new Set() }, // committed Models facet filter (M2, vi-226af1f6629b); empty = unfiltered
  settingsFacetDraft: null, // the Filters sheet's transient selection (same shape) — committed only on Apply
  settingsFacetQuery: '',   // the Filters sheet's chip-list search
  doctorStatus: null,     // GET /api/v1/doctor/status payload
  doctorError: null,      // last doctor status load error
  doctorReportOpen: false, // Health: "View last report" inline toggle (wp2-doctor-ui)
  systemAttention: null,  // GET /api/v1/system/attention payload (array) — the
                          // one System control's badge + the Needs-attention
                          // section (unified System surface, 2026-10-29)
  systemActivity: null,   // GET /api/v1/system/activity payload (array)
  systemFocusId: null,    // an attention/activity row to highlight after render
                          // (a notification's #sys= deep link)
  systemActivityOpen: false, // the Activity feed's expand toggle — view-local
                             // state only, default collapsed on every entry
  systemStatsOpen: false,    // the "System status" stats disclosure — default collapsed
  failureSheet: null,     // cached failure detail: { id, detail } (GET /system/failure)
  authOptions: { gatewayUrl: null, instanceId: null, via: null, directSso: null }, // GET /auth/options answer (WP-08); `via` stays null = unknown until it replies; `directSso` stays null = unknown
  meInstanceLabel: null,  // /me's instance_label (the gateway label; the profile chip's fallback text)
  meRole: null,           // /me's role string ('operator' gates the About profile-switch link, WP-08)
  offline: false,          // network-down flag (H4): set on the first failed
                           // api() call, cleared on the first success; the
                           // "last known state" notice rides it
};

/**
 * Views are pushed as history entries on the SAME url, so the hardware back
 * button pops one view instead of closing the TWA. The url never changes, so
 * neither the static server nor the service worker needs a route for it.
 */
function navigate(view, id) {
  if (view === 'settings') { if (listPlace.keepSettings) listPlace.keepSettings = false; else listPlace.y.settings = 0; } // only back/reload restore Settings, a fresh visit starts at the top
  if (state.view !== null) history.pushState({ v: view, id: id || null }, '');
  renderView(view, id);
}
function renderView(view, id) {
  if (typeof listPlaceRemember === 'function') listPlaceRemember(view); // the list/archive offset, before this view's DOM is replaced
  if (view === 'conversation' || view === 'list') perfOpen = { v: view === 'list' ? 'list' : 'conv', t0: perfNow() }; // open-latency clock (perf telemetry)
  stopSystemPolling();
  stopLiveWatch();
  passwordsHideAll(); // any view change wipes a shown password
  // Leaving the conversation detail view (back button, list switch, any
  // view change) — or opening a DIFFERENT conversation — must not leave a
  // recording playing: stop every live playback (back-nav cleanup).
  if (state.view === 'conversation' && (view !== 'conversation' || String(id || '') !== String(state.conversationId || ''))) stopAllAudio();
  // The docked Notes panel belongs to one conversation: leaving it (or opening
  // another) closes the panel and hands the page its space back.
  if (typeof notesPanelEl !== 'undefined' && notesPanelEl
    && (view !== 'conversation' || String(id || '') !== String(notesSheetState && notesSheetState.convId || ''))) closeNotesPanel();
  // Any explicit navigation cancels a pending auto-navigate: the operator has
  // said where they want to be and the app must not move them again.
  state.awaitRoute = null;
  // Selection mode is a list-surface state (2026-10-18): any navigation —
  // including into the archive, where the selection bar cannot follow — ends
  // it. The list's own entry points (a row's long-press Select, the bulk
  // bars' Select) set it directly without a renderView pass, so this never
  // fights them.
  state.selected = null;
  if (view === 'list') return showList();
  if (view === 'triage') return showTriage();
  if (view === 'conversation') return showConversation(id);
  if (view === 'system') return showSystem(id);
  if (view === 'archive') return showArchive();
  if (view === 'kb') return showKb();
  if (view === 'settings') return showSettings(id);
  return showLogin();
}

function viewRoot() {
  return document.getElementById('view-root');
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

function getToken() {
  try { return localStorage.getItem(LS_TOKEN); } catch { return null; }
}

function saveSession(token, tenantId) {
  try {
    localStorage.setItem(LS_TOKEN, token);
    localStorage.setItem(LS_TENANT, tenantId);
  } catch { /* private mode: session lives for the page only */ }
}

function clearSession() {
  try {
    localStorage.removeItem(LS_TOKEN);
    localStorage.removeItem(LS_TENANT);
  } catch { /* ignore */ }
  // No session, no account to keep an unsent to-do for: sign-out, an expired
  // session and a switch of account all pass here, and the text typed under
  // the last account must never reach the next one.
  if (typeof todoDraft === 'string') todoDraft = '';
  if (typeof todoRenderedSig !== 'undefined') todoRenderedSig = null;
}

// ---------------------------------------------------------------------------
// To-do section (tenant-scoped server-backed, localStorage migration on boot)
// ---------------------------------------------------------------------------

const TODO_TEXT_MAX = 500;
const TODO_MAX = 200;
const todoState = { loaded: false, items: [] };
let todoMigrationPromise = null;
/** What the operator has in the add field and has not added yet — typed or
 *  dictated. The card is rebuilt whenever the list changes, and the field with
 *  it, so the text lives here and every rebuild puts it back. */
let todoDraft = '';
/** What the card on the page was built from, as todoSignature() text (null
 *  until one is built). */
let todoRenderedSig = null;

/** Everything the card's markup depends on: the rows, whether the list has
 *  loaded, the two view states (collapsed, show-all), and whether the main
 *  recorder is busy (the add row's record button exists only when it is not). */
function todoSignature() {
  const rows = (Array.isArray(todoState.items) ? todoState.items : []).map((t) => [t.id, t.text, t.done]);
  const mainRecorderBusy = typeof state !== 'undefined' && !!state.capture;
  return JSON.stringify([rows, todoState.loaded, todoCollapsedPref(), todoShowAll, mainRecorderBusy]);
}

function renderTodoStripIntoDom() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const sections = document.querySelectorAll('.todo-section');
  if (!sections.length) return;
  // Every inbox event asks the app to refresh. A refresh that brings the app
  // no change must not touch the card: the text being typed or dictated, the
  // keyboard focus and a recording in flight all live in its nodes.
  if (todoRenderedSig === todoSignature()) return;
  for (const sec of sections) {
    if (sec && typeof sec.replaceWith === 'function') sec.replaceWith(renderTodoSection());
  }
}

async function fetchTodos() {
  try {
    const res = await api('/todos');
    if (res && res.ok && Array.isArray(res.todos)) {
      todoState.items = res.todos;
      todoState.loaded = true;
      renderTodoStripIntoDom();
      return true;
    }
  } catch { /* keep prior todoState on transient fetch failure */ }
  return false;
}

function addTodo(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.length > TODO_TEXT_MAX) return false;
  const tokenBefore = getToken();
  const tempId = 'temp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const now = new Date().toISOString();
  // A new to-do joins the end of the open items. Behind the fold it would be
  // out of sight, as if the add had failed: unfold the list when it lands there.
  if (!todoShowAll && todoState.items.filter((t) => !t.done).length + 1 > TODO_VISIBLE_ROWS) todoShowAll = true;
  todoState.items = todoState.items.concat([{ id: tempId, text: trimmed, done: false, createdAt: now, updatedAt: now }]).slice(-TODO_MAX);
  renderTodoStripIntoDom();
  todoBringIntoView(tempId);
  api('/todos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: trimmed }),
  }).then((res) => {
    if (!res || !res.ok || !res.todo) throw new Error('bad response');
    const idx = todoState.items.findIndex((t) => t.id === tempId);
    if (idx !== -1) {
      todoState.items = todoState.items.slice();
      todoState.items[idx] = res.todo;
    } else {
      todoState.items = todoState.items.concat([res.todo]).slice(-TODO_MAX);
    }
    todoState.loaded = true;
    renderTodoStripIntoDom();
  }).catch(() => {
    // Only this to-do's own row leaves the list: another add may still be
    // saving, and a refresh may have brought changes worth keeping.
    todoState.items = todoState.items.filter((t) => t.id !== tempId);
    // The box was emptied when the add started. Put the words back so one tap
    // on + retries — unless the session ended meanwhile: its text belongs to
    // the account that typed it and must never reach the next one.
    if (tokenBefore && getToken() === tokenBefore && !String(todoDraft).trim()) {
      todoDraft = trimmed;
      // A refresh may have rebuilt the card while the save was in flight, so
      // the list reads as unchanged: make sure the card is built with the words.
      todoRenderedSig = null;
    }
    renderTodoStripIntoDom();
    showNotice('Could not save to-do — check your connection and try again.');
  });
  return true;
}

/** Bring a to-do just added into view: the list may have grown past the
 *  bottom of the screen, and that row is the only sign the add worked. */
function todoBringIntoView(id) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const row = document.querySelector('.todo-section .todo-item[data-todo-id="' + id + '"]');
  if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
}

function toggleTodo(id) {
  const idx = todoState.items.findIndex((t) => t.id === id);
  if (idx === -1) return false;
  const current = todoState.items[idx];
  const nextDone = !current.done;
  const snapshot = todoState.items.slice();
  todoState.items = todoState.items.slice();
  todoState.items[idx] = { ...current, done: nextDone };
  renderTodoStripIntoDom();
  if (String(id).startsWith('temp-')) return true;
  api('/todos/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ done: nextDone }),
  }).then((res) => {
    if (!res || !res.ok || !res.todo) throw new Error('bad response');
    const i = todoState.items.findIndex((t) => t.id === id);
    if (i !== -1) {
      todoState.items = todoState.items.slice();
      todoState.items[i] = res.todo;
      renderTodoStripIntoDom();
    }
  }).catch(() => {
    todoState.items = snapshot;
    renderTodoStripIntoDom();
    showNotice('Could not update to-do — check your connection and try again.');
  });
  return true;
}

function deleteTodo(id) {
  const snapshot = todoState.items.slice();
  todoState.items = todoState.items.filter((t) => t.id !== id);
  renderTodoStripIntoDom();
  if (String(id).startsWith('temp-')) return true;
  api('/todos/' + encodeURIComponent(id), {
    method: 'DELETE',
  }).then((res) => {
    if (!res || !res.ok) throw new Error('bad response');
  }).catch(() => {
    todoState.items = snapshot;
    renderTodoStripIntoDom();
    showNotice('Could not delete to-do — check your connection and try again.');
  });
  return true;
}

function clearCompletedTodos() {
  const snapshot = todoState.items.slice();
  todoState.items = todoState.items.filter((t) => !t.done);
  renderTodoStripIntoDom();
  api('/todos/clear-done', {
    method: 'POST',
  }).then((res) => {
    if (!res || !res.ok) throw new Error('bad response');
  }).catch(() => {
    todoState.items = snapshot;
    renderTodoStripIntoDom();
    showNotice('Could not clear completed to-dos — check your connection and try again.');
  });
  return true;
}

async function migrateLocalTodos() {
  let raw = null;
  try {
    raw = localStorage.getItem(LS_TODOS);
  } catch { return false; }
  if (!raw) return true;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch { return false; }
  if (!Array.isArray(parsed)) return false;
  const valid = [];
  for (const item of parsed) {
    if (item && typeof item === 'object' && typeof item.text === 'string' && typeof item.done === 'boolean') {
      const trimmed = item.text.trim();
      if (trimmed && trimmed.length <= TODO_TEXT_MAX) {
        valid.push({ text: trimmed, done: item.done });
      }
    }
  }
  const existing = new Set((todoState.items || []).map((t) => t.text));
  const created = [];
  try {
    for (const item of valid) {
      if (existing.has(item.text)) continue;
      existing.add(item.text);
      const postRes = await api('/todos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: item.text }),
      });
      if (!postRes || !postRes.ok || !postRes.todo) throw new Error('post failed');
      let saved = postRes.todo;
      if (item.done) {
        const patchRes = await api('/todos/' + encodeURIComponent(saved.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ done: true }),
        });
        if (!patchRes || !patchRes.ok || !patchRes.todo) throw new Error('patch failed');
        saved = patchRes.todo;
      }
      created.push(saved);
    }
    if (created.length > 0) {
      todoState.items = (todoState.items || []).concat(created).slice(-TODO_MAX);
      if (typeof renderTodoStripIntoDom === 'function') renderTodoStripIntoDom();
    }
    localStorage.removeItem(LS_TODOS);
    return true;
  } catch {
    if (created.length > 0) {
      todoState.items = (todoState.items || []).concat(created).slice(-TODO_MAX);
      if (typeof renderTodoStripIntoDom === 'function') renderTodoStripIntoDom();
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// API helper — bearer auth, 401 → login, never throws raw
// ---------------------------------------------------------------------------

/** Relay speed RS3: the conditional-GET cache — path -> { etag, body } of the
 *  newest 200 that carried an ETag, at most CONDITIONAL_CACHE_MAX paths (the
 *  Recent list, the open conversation and a few recently opened ones). */
const CONDITIONAL_CACHE_MAX = 4;
const conditionalCache = new Map();

class ApiError extends Error {
  constructor(status, message, serverError, body) {
    super(message);
    this.status = status;
    // The server's own error word (body.error), for callers that map known
    // refusals to plain words (follow-ups v2).
    if (typeof serverError === 'string' && serverError) this.serverError = serverError;
    // The parsed response body when there was one — callers that need more
    // than the error word read it here (settingsPatch's no-auto-helper guard
    // takes the warning text off e.body.warning).
    if (body !== undefined && body !== null) this.body = body;
  }
}

/**
 * Structured detail for a thrown fetch (diagnostic log): method, path without
 * its query, error NAME only (never the message), navigator.onLine, elapsed
 * ms, and for an upload only counts, sizes and MIME types — never file names
 * or text values.
 */
function describeFetchFailure(path, opts, e, startedAtMs) {
  const method = (opts && opts.method) || 'GET';
  const cleanPath = String(path).split('?')[0];
  const errName = String((e && e.name) || 'Error').slice(0, 40);
  const online = typeof navigator !== 'undefined' ? navigator.onLine : 'unknown';
  let bodyPart = 'body=none';
  const body = opts && opts.body;
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    let n = 0;
    let bytes = 0;
    const types = [];
    body.forEach((v) => {
      if (typeof Blob !== 'undefined' && v instanceof Blob) {
        n += 1;
        bytes += v.size;
        const t = v.type || 'unknown';
        if (!types.includes(t)) types.push(t);
      }
    });
    bodyPart = 'body=formdata files=' + n + ' bytes=' + bytes + ' types=' + (types.join(',') || 'unknown');
  } else if (typeof body === 'string') {
    bodyPart = 'body=json bytes=' + body.length;
  }
  return 'fetch failed ' + method + ' ' + cleanPath + ' ' + errName + ' online=' + online +
    ' ms=' + (Date.now() - startedAtMs) + ' ' + bodyPart;
}

async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  const token = getToken();
  if (token) headers['Authorization'] = 'Bearer ' + token;
  // Relay speed RS3: a conditional GET re-validates this path's last 200; the
  // server answers 304 only when its body is byte-identical to that one.
  const cached = opts.conditional ? conditionalCache.get(path) : undefined;
  if (cached) headers['If-None-Match'] = cached.etag;
  let res;
  const startedAtMs = Date.now();
  try {
    const init = Object.assign({}, opts, { headers });
    delete init.uploadFailureNotice;
    delete init.conditional;
    res = await fetch(API + path, init);
    perfNoteResponse(res);
    // Shell-update enforcement (2026-10-24 WP-1): the server decorates every
    // response with x-shell-version; if it disagrees with this client's
    // SHELL_VERSION, a new shell is on disk. Trigger an update+reload — this is
    // the primary shell-update trigger on every origin; WS nudges do not
    // carry shell versions.
    const remoteShell = res.headers && res.headers.get('x-shell-version');
    if (remoteShell && remoteShell !== SHELL_VERSION) {
      updateAndReload(remoteShell);
    }
  } catch (e) {
    clientLogFailure(describeFetchFailure(path, opts, e, startedAtMs));
    if (opts.uploadFailureNotice) {
      // An upload that dies mid-flight says nothing about connectivity: no offline banner.
      throw new ApiError(0, 'The upload did not go through. Your attachment was kept — tap send to try again.');
    }
    if (!state.offline) {
      state.offline = true;
      showNotice('You appear to be offline — showing the last known state.');
    }
    throw new ApiError(0, 'Could not reach the server.');
  }
  if (res.status === 401) {
    clearSession();
    showLogin('Your session expired. Sign in again.');
    throw new ApiError(401, 'unauthorized');
  }
  if (res.status === 304 && cached) {
    if (state.offline) {
      state.offline = false;
      clearNotice();
    }
    return cached.body;
  }
  let body = null;
  const jsonT0 = perfNow();
  try { body = await res.json(); } catch { /* non-JSON body */ }
  perfJson(path, perfNow() - jsonT0);
  if (!res.ok || (body && body.ok === false)) {
    if (res.status >= 500) clientLogFailure('server error ' + res.status + ' ' + (opts.method || 'GET') + ' ' + String(path).split('?')[0]);
    if (body && body.error) console.warn('API error:', body.error);
    // Any other 4xx says why: the server's plain `message`, else its error word.
    const refused = res.status >= 400 && res.status < 500 && body;
    const userMsg = res.status >= 500 ? 'Something went wrong on the server.'
      : res.status === 413 ? 'That is too large to send in one go (90 MB limit). Send fewer attachments at a time.'
      : res.status === 404 ? 'Could not find that.'
      : res.status === 403 ? 'You do not have permission to do that.'
      : refused && typeof body.message === 'string' && body.message ? body.message
      : refused && typeof body.error === 'string' && body.error ? ('The app refused this: ' + body.error).slice(0, 'The app refused this: '.length + 200)
      : 'Something went wrong.';
    throw new ApiError(res.status, userMsg, body && body.error, body);
  }
  if (opts.conditional) rememberConditional(path, res, body);
  if (state.offline) {
    state.offline = false;
    clearNotice();
  }
  return body;
}

/** Relay speed RS3: records the conditional-GET entry for `path`. A 200 with
 *  an ETag replaces it; a 200 without one forgets the path. The oldest path
 *  goes first past CONDITIONAL_CACHE_MAX. A 304 hands back the same object
 *  the last 200 returned, so callers never mutate it beyond what the server
 *  would re-send. */
function rememberConditional(path, res, body) {
  const etag = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null;
  conditionalCache.delete(path);
  if (!etag || body === null) return;
  conditionalCache.set(path, { etag, body });
  while (conditionalCache.size > CONDITIONAL_CACHE_MAX) conditionalCache.delete(conditionalCache.keys().next().value);
}

/**
 * The original recording, as a same-origin blob: URL. Unlike `api()` this
 * expects a binary body, not JSON — the audio route (GET /tasks/:id/audio)
 * has no other caller. An `<audio src>` attribute can't carry the bearer
 * header the API requires, so playback always goes through this fetch first;
 * the browser's native scrubbing then works on the already-loaded blob with
 * no further network round-trip.
 */
async function fetchAudioUrl(taskId) {
  const headers = {};
  const token = getToken();
  if (token) headers['Authorization'] = 'Bearer ' + token;
  let res;
  try {
    res = await fetch(API + '/tasks/' + taskId + '/audio', { headers });
  } catch (e) {
    throw new ApiError(0, 'Could not reach the server.');
  }
  if (res.status === 401) {
    clearSession();
    showLogin('Your session expired. Sign in again.');
    throw new ApiError(401, 'unauthorized');
  }
  if (!res.ok) throw new ApiError(res.status, 'Something went wrong on the server.');
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

/** Step-snapshot thumbnails (checkpoint-only on the server: ask, answer,
 *  completion). Same raw-fetch shape as fetchLiveFrame: binary + bearer
 *  header. Blob URLs are cached per (taskId,eventId) for the page session so
 *  a re-render never refetches; a 404 / failure resolves null (the img is
 *  dropped — no broken-image glyph) and is not cached so a tap can retry. */
const snapBlobCache = new Map(); // 'taskId|eventId' -> Promise<string|null>
const SNAP_AUTO_TURNS = 3;       // newest turns that auto-load; older sit behind "Show screenshot"

function loadSnap(taskId, eventId) {
  const key = taskId + '|' + eventId;
  const hit = snapBlobCache.get(key);
  if (hit) return hit;
  const p = (async () => {
    try {
      const headers = {};
      const token = getToken();
      if (token) headers['Authorization'] = 'Bearer ' + token;
      const res = await fetch(API + '/tasks/' + encodeURIComponent(taskId) + '/snaps/' + eventId, { headers });
      if (res.status === 401) { clearSession(); showLogin('Your session expired. Sign in again.'); return null; }
      if (!res.ok) return null;
      return URL.createObjectURL(await res.blob());
    } catch { return null; }
  })();
  snapBlobCache.set(key, p);
  p.then((u) => { if (!u && snapBlobCache.get(key) === p) snapBlobCache.delete(key); });
  return p;
}

let snapObserver = null;
function snapVisibilityObserver() {
  if (snapObserver || typeof IntersectionObserver === 'undefined') return snapObserver;
  snapObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      const el = en.target;
      snapObserver.unobserve(el);
      const fill = el.__snapFill;
      if (fill) fill();
    }
  }, { rootMargin: '200px 0px' });
  return snapObserver;
}

async function fillSnapImg(img, taskId, eventId) {
  const url = await loadSnap(taskId, eventId);
  if (url) img.src = url; else img.remove();
}

/** Lazy thumbnail: fetches only once the img is within ~200px of the
 *  viewport (a hidden/collapsed work log never intersects). */
function attachSnap(img, taskId, eventId) {
  const key = taskId + '|' + eventId;
  if (snapBlobCache.has(key)) { fillSnapImg(img, taskId, eventId); return; } // cached: no network
  const obs = snapVisibilityObserver();
  if (!obs) { fillSnapImg(img, taskId, eventId); return; }
  img.__snapFill = () => fillSnapImg(img, taskId, eventId);
  obs.observe(img);
}

/** Older turns: an explicit tap fetches the screenshot on demand. */
function snapOnDemand(taskId, eventId) {
  const btn = h('button', { class: 'chip', type: 'button' }, 'Show screenshot');
  btn.onclick = () => {
    const img = h('img', { class: 'work-snap', alt: 'Screen at that step' });
    const wrap = h('button', {
      class: 'work-snap-btn', type: 'button',
      onclick: () => { if (img.src) openImageOverlay(img.src, 'Step screenshot'); },
    }, img);
    btn.replaceWith(wrap);
    fillSnapImg(img, taskId, eventId);
  };
  return btn;
}

/** task_ids of the newest SNAP_AUTO_TURNS turns of the conversation that have
 *  any snapshot — only those auto-load thumbnails. */
function recentSnapTaskIds(conv) {
  const ids = new Set();
  const tasks = (conv && conv.tasks) || [];
  for (let i = tasks.length - 1; i >= 0 && ids.size < SNAP_AUTO_TURNS; i--) {
    if (tasks[i].snap_event_ids && tasks[i].snap_event_ids.length) ids.add(tasks[i].task_id);
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Server view time, the one-time read-mark upload, the list hold (thread lifecycle, 2026-09-17)
// ---------------------------------------------------------------------------

/** Answer keys (`<conversation_id>|<answer_landed_at>`) this page already
 *  posted a view for — one POST per answer per page session. */
const viewPosts = new Set();

/** Records the operator's view of a conversation's current answer on the
 *  server: only while the page is visible (a background tab never marks
 *  anything), only for an answer the server still shows unviewed, once per
 *  answer. The server writes only when the thread is unviewed for that answer,
 *  so a re-open never restarts the Viewed hour. */
function postConversationViewed(conv) {
  if (document.hidden || !conv || !conv.answer_landed_at) return;
  if (conv.viewed_at && Date.parse(conv.viewed_at) >= Date.parse(conv.answer_landed_at)) return;
  const key = conv.conversation_id + '|' + conv.answer_landed_at;
  if (viewPosts.has(key)) return;
  viewPosts.add(key);
  api('/conversations/' + encodeURIComponent(conv.conversation_id) + '/viewed', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }).catch(() => { viewPosts.delete(key); });
}

/** Close conversation notifications when the operator opens the thread.
  *  Posts a message to the service worker; silent no-op if no controller.
  *  Caller must invoke this OUTSIDE the skip guards (a re-open of an already-
  *  viewed thread must still sweep a lingering tray card). */
function closeConversationNotifications(conv) {
  if (!navigator.serviceWorker?.controller) return;
  navigator.serviceWorker.controller.postMessage({
    type: 'close-conversation',
    id: conv.conversation_id,
  });
}

/** The one-time upload's re-entry guard (a poll can land mid-upload). */
const legacyMarks = { uploading: false };

/** One-time migration of this device's pre-wave read marks (`vi.read`: a
 *  `{ seen, at }` object or a legacy updated_at string) to the server's view
 *  time. Each mark whose conversation the server shows with an unviewed answer
 *  is posted with the mark's own open time — the server honours `at` only
 *  where it has no view time — and then the store is removed. A network
 *  failure keeps the store so the next list load retries. */
async function uploadLegacyReadMarks(conversations) {
  if (legacyMarks.uploading) return;
  let raw = null;
  try { raw = localStorage.getItem('vi.read'); } catch { return; }
  if (raw === null) return;
  legacyMarks.uploading = true;
  try {
    let marks = {};
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) marks = parsed;
    } catch { marks = {}; }
    for (const c of conversations) {
      const mark = marks[c.conversation_id];
      if (mark === undefined || mark === null || !c.answer_landed_at || c.viewed_at) continue;
      const atMs = typeof mark === 'object'
        ? (typeof mark.at === 'number' && mark.at > 0 ? mark.at : Date.parse(mark.seen))
        : Date.parse(mark);
      if (!Number.isFinite(atMs)) continue;
      try {
        await api('/conversations/' + encodeURIComponent(c.conversation_id) + '/viewed', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ at: new Date(atMs).toISOString() }),
        });
      } catch (e) {
        if (!e || e.status === 0) return; // offline: keep the store for the next load
      }
    }
    try { localStorage.removeItem('vi.read'); } catch { /* private mode */ }
  } finally {
    legacyMarks.uploading = false;
  }
}

/**
 * Keeping the operator's place (2026-12-09). The phone's list and archive scroll the
 * WINDOW and every view swap rebuilds the page, so "back" used to land at the top.
 * Leaving the list or the archive remembers window.scrollY per view (listPlaceRemember);
 * showing it again arms ONE pending restore (listPlaceArm) that waits, up to 3 s, until
 * the rows have made the page tall enough, then scrolls there. A touch, wheel or key
 * from the operator abandons it at once. The same ticker restores a reloaded
 * conversation's place. The split viewport keeps its own pane scroll and never arms.
 */
const LIST_PLACE_MS = 3000;
const listPlace = { y: { list: 0, archive: 0, settings: 0 }, sub: null, keepSettings: false, want: null, timer: null, lastSet: null, setAt: 0, convSeed: null };

function listPlaceRemember(next) {
  if (isSplitViewport()) return;
  const cur = state.view;
  if ((cur !== 'list' && cur !== 'archive' && cur !== 'settings') || next === cur) return;
  const w = listPlace.want;
  listPlace.y[cur] = w && w.view === cur ? w.y : Math.max(0, Math.round(window.scrollY || 0));
  if (cur === 'settings') listPlace.sub = state.settingsSubview;
}

function listPlaceCancel() {
  listPlace.want = null;
  if (listPlace.timer !== null) { clearInterval(listPlace.timer); listPlace.timer = null; }
}

function listPlaceWant(view, y, id) {
  listPlaceCancel();
  listPlace.want = { view, y, id: id || null, until: Date.now() + LIST_PLACE_MS, lastMax: null, stableAt: Date.now() };
  listPlace.timer = setInterval(listPlaceTick, 60);
  listPlaceTick();
}

/** Showing a list-shaped view: restore the offset left behind (once). */
function listPlaceArm(view) {
  if (isSplitViewport()) { listPlaceCancel(); return; }
  if (view === 'settings' && !(listPlace.y.settings > 0)) return; // an in-place re-render of Settings must not stand a pending restore down
  listPlaceCancel();
  const y = listPlace.y[view] || 0;
  listPlace.y[view] = 0;
  if (view === 'settings' && listPlace.sub !== state.settingsSubview) return; // another section: starts at the top
  if (y > 0) listPlaceWant(view, y, null);
}

function listPlaceTick() {
  const w = listPlace.want;
  if (!w) return;
  if (state.view !== w.view || (w.id && String(state.conversationId || '') !== String(w.id))) {
    listPlaceCancel();
    return;
  }
  const expired = Date.now() > w.until;
  try {
    const root = document.documentElement;
    const max = root.scrollHeight - window.innerHeight;
    if (max < w.y - 1) {
      // A conversation can come back SHORTER than it was (earlier turns fold once seen): when the
      // saved offset is out of reach for good (height settled, or the window is over) land on the
      // current end - the newest turn - never leave the page at the top.
      if (w.view === 'conversation') {
        if (w.lastMax !== max) { w.lastMax = max; w.stableAt = Date.now(); }
        if (expired || Date.now() - w.stableAt >= 600) {
          if (Math.abs(window.scrollY - max) > 2) {
            listPlace.lastSet = Math.max(0, max);
            listPlace.setAt = Date.now();
            window.scrollTo({ top: Math.max(0, max), left: 0, behavior: 'instant' });
          }
          listPlaceCancel();
        }
        return;
      }
      if (expired) listPlaceCancel();
      return; // the rows are not in yet
    }
    if (expired) { listPlaceCancel(); return; }
    if (Math.abs(window.scrollY - w.y) > 2) {
      listPlace.lastSet = w.y;
      listPlace.setAt = Date.now();
      window.scrollTo({ top: w.y, left: 0, behavior: 'instant' });
    }
  } catch { /* no layout here (test sandbox) */ }
}

/** A scroll event that is our own restore landing is not the operator moving. */
function listPlaceOwnScroll() {
  return listPlace.lastSet !== null && Date.now() - listPlace.setAt < 400 && Math.abs(window.scrollY - listPlace.lastSet) <= 2;
}

/** The operator's own input abandons a pending restore. */
function listPlaceOperatorInput() {
  if (listPlace.want) listPlaceCancel();
}

const RELOAD_PLACE_KEY = 'vi.reloadPlace';
const RELOAD_PLACE_VIEWS = ['list', 'archive', 'conversation', 'kb', 'system', 'settings'];
const RELOAD_PLACE_MAX_AGE_MS = 10 * 60 * 1000;

/** pagehide (every reload: the update bar's Refresh, doShellReload, pull-to-refresh):
 *  write where the operator is so the next boot can come back to it. */
function writeReloadPlace() {
  try {
    const v = state.view;
    if (RELOAD_PLACE_VIEWS.indexOf(v) < 0) return;
    if (isSplitViewport()) return; // the desktop split reloads exactly as before: nothing is recorded
    const w = listPlace.want;
    const pend = w && w.view === v ? w : null;
    const cur = Math.max(0, Math.round(window.scrollY || 0));
    const y = pend ? pend.y : cur;
    // At the end of a conversation (the newest turn): come back by landing on the newest again, not on a pixel offset.
    const max = Math.max(0, (document.documentElement.scrollHeight || 0) - (window.innerHeight || 0));
    const bottom = v === 'conversation' && !pend && cur >= max - 8;
    const lists = { list: listPlace.y.list || 0, archive: listPlace.y.archive || 0 };
    if (v === 'list' || v === 'archive') lists[v] = y;
    const id = v === 'conversation' ? state.conversationId : (v === 'settings' ? state.settingsSubview : null);
    sessionStorage.setItem(RELOAD_PLACE_KEY, JSON.stringify({ v, id: id || null, y, bottom, lists, at: Date.now() }));
  } catch { /* storage blocked or absent */ }
}

/** Boot: read AND delete the record; null when missing, old or malformed. */
function takeReloadPlace() {
  let raw = null;
  try {
    raw = sessionStorage.getItem(RELOAD_PLACE_KEY);
    sessionStorage.removeItem(RELOAD_PLACE_KEY);
  } catch { return null; }
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw);
    if (!rec || typeof rec !== 'object' || typeof rec.at !== 'number') return null;
    const age = Date.now() - rec.at;
    if (age < -60000 || age > RELOAD_PLACE_MAX_AGE_MS) return null;
    if (RELOAD_PLACE_VIEWS.indexOf(rec.v) < 0) return null;
    const num = (n) => (typeof n === 'number' && isFinite(n) && n > 0 ? Math.round(n) : 0);
    const id = typeof rec.id === 'string' && /^[A-Za-z0-9_.-]{1,120}$/.test(rec.id) ? rec.id : null;
    if (rec.v === 'conversation' && !id) return null;
    const lists = rec.lists && typeof rec.lists === 'object' ? rec.lists : {};
    return { v: rec.v, id, y: num(rec.y), bottom: rec.bottom === true, lists: { list: num(lists.list), archive: num(lists.archive) } };
  } catch { return null; }
}

/** First render of a reloaded conversation: arm its saved offset (instead of the land-on-newest scroll). */
function listPlaceRestoreConversation(id) {
  const seed = listPlace.convSeed;
  listPlace.convSeed = null;
  if (!seed || String(seed.id) !== String(id) || isSplitViewport()) return false;
  if (seed.bottom) return false; // was at the newest turn: the normal land-on-newest scroll does it
  listPlaceWant('conversation', seed.y, id);
  return true;
}

/** Boot: hand the record's offsets to the views that will show. */
function listPlaceSeed(place) {
  listPlace.y.list = place.lists.list;
  listPlace.y.archive = place.lists.archive;
  if (place.v === 'list') listPlace.y.list = place.y;
  if (place.v === 'archive') listPlace.y.archive = place.y;
  if (place.v === 'conversation') listPlace.convSeed = { id: place.id, y: place.y, bottom: place.bottom === true };
  if (place.v === 'settings') { listPlace.y.settings = place.y; listPlace.sub = place.id || 'index'; listPlace.keepSettings = true; }
}

/** The list re-render hold — see LIST_IDLE_MS. */
const listHold = { lastInteractionAt: 0, pending: false, timer: null };

function markListInteraction() {
  listHold.lastInteractionAt = Date.now();
}

/** True while a re-render would move rows under the operator's finger: a
 *  touch, wheel or scroll within LIST_IDLE_MS, with the list scrolled away
 *  from the top. */
function listRenderHeld() {
  return Date.now() - listHold.lastInteractionAt < LIST_IDLE_MS && listScrollTop() > 0;
}

/** Applies a held list render once the operator is idle or at the top;
 *  re-checks after LIST_IDLE_MS while still held. */
function flushHeldListRender() {
  if (!listHold.pending) return;
  if (listRenderHeld()) {
    if (listHold.timer === null) {
      listHold.timer = setTimeout(() => {
        listHold.timer = null;
        flushHeldListRender();
      }, LIST_IDLE_MS);
    }
    return;
  }
  listHold.pending = false;
  if (state.view === 'list' || (state.view === 'conversation' && isSplitViewport())) renderListBody();
}

function onListScroll() {
  if (typeof listPlaceOwnScroll === 'function' && listPlaceOwnScroll()) return; // our own restore landing is not the operator
  markListInteraction();
  if (listScrollTop() <= 0) flushHeldListRender();
}

/** The 'needs you' predicate behind conversationLines' next-action fallback
 *  ("Needs your answer"): awaiting_input state or any open typed input
 *  request. The list's status word and the topbar badge read the server's
 *  status token instead (thread lifecycle, 2026-09-17). */
function conversationNeedsYou(conv) {
  return conv.state === 'awaiting_input' || conv.pending_input_count > 0;
}

// ---------------------------------------------------------------------------
// Browser notifications (vi-08b2360d27b3) — purely client-side. The 4 s poll
// is the event source; the Notifications API (via the service worker) is the
// channel. Fires only while the page is hidden — the visible app already
// shows the change in place — and the first scan seeds without notifying (no
// backlog storm). Best-effort end to end: a notification failure must never
// throw into the poll loop.
// ---------------------------------------------------------------------------

const notifSupported = 'Notification' in window;
/** conversation_id -> { pending, state } as of the last scan. */
const notifSeen = new Map();
let notifFirstScan = true;
/** True once THIS page has had its Web Push subscription acknowledged by the
 *  server: the server then owns OS notifications for answer/input events (it
 *  pushes on completion whether the app is open or not), so the page-side poll
 *  must NOT also post one. Two same-event notifications under different tags
 *  was the operator's "notifications as spam" report (2026-09-17). Falls back
 *  to in-app notifications when there is no acknowledged subscription (push
 *  unsupported, permission missing, or the subscribe POST failed; the next
 *  launch posts again). */
let pushSubscribed = false;

function notificationsOn() {
  return notifSupported && Notification.permission === 'granted';
}

// ---------------------------------------------------------------------------
// Web Push subscription (real push — arrives even with the app closed).
// Best-effort end to end: any failure here (unsupported browser, denied
// permission, network error) must never throw into a caller.
// ---------------------------------------------------------------------------

/** Standard VAPID applicationServerKey conversion: base64url -> Uint8Array. */
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

/** Subscribes this device to server-sent Web Push and registers the
 *  subscription with the server on EVERY call. The server store upserts by
 *  endpoint, so re-posting an existing browser subscription is idempotent,
 *  and it re-teaches a server that dropped the endpoint (a 404/410 prune).
 *  pushSubscribed turns true only after the server acknowledged the POST. */
async function subscribeWebPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const keyBody = await api('/push/vapid-public-key');
      const publicKey = keyBody && keyBody.publicKey;
      if (!publicKey) return;
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    await api('/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON(), userAgent: navigator.userAgent }),
    });
    pushSubscribed = true;
  } catch (e) {
    console.warn('subscribeWebPush failed', e);
  }
}

/** OS notification body preview cap — mirrors src/contracts.ts
 *  NOTIF_BODY_MAX and the pa dispatcher's copy in pa/src/lib/web-push.ts
 *  (vi-77c9ccd3865e, 2026-09-14). The full text stays in the app; the
 *  notification is a preview. */
const NOTIF_BODY_MAX = 140;

/** Word-boundary cut to the preview cap with an ellipsis — same tail rule
 *  as firstSentence. */
function clipNotifBody(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > NOTIF_BODY_MAX
    ? t.slice(0, NOTIF_BODY_MAX - 1).replace(/\s+\S*$/, '') + '…'
    : t;
}

/** Service-worker notification when possible, page-context otherwise. */
async function showNotif(title, body, tag, url) {
  const clipped = clipNotifBody(body);
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        await reg.showNotification(title, {
          body: clipped,
          tag: tag,
          icon: './icons/icon-192.png',
          // Monochrome status-bar glyph — the colour icon paints as a block
          // on Android and Chrome's badge shows instead (see sw.js).
          badge: './icons/badge-96.png',
          // Tag replacement must never re-sound/re-vibrate.
          renotify: false,
          data: { url: url || './' },
        });
        return;
      }
    }
    new Notification(title, { body: clipped, tag: tag });
  } catch { /* best-effort */ }
}

/**
 * Diff the fresh scan against `notifSeen` and notify on the two triggers: a
 * conversation becomes "needs you" (state → awaiting_input, or
 * pending_input_count increases) and a response lands (state → done or
 * → failed). Titles come from conversationLines — the same derivation the
 * rows use, never a second title source.
 *
 * A tick that trips several conversations posts ONE coalesced card
 * ('pa-updates', "Personal Assistant — N updates") instead of a burst of
 * separate ones — the server push path already coalesces under its shared
 * 'pa-attention' tag; the poll path was the only multi-card emitter
 * (operator report: notification spam when several land in one 4s tick).
 * A single trigger keeps its own titled card and per-conversation tag.
 */
function maybeNotify(conversations) {
  const scan = new Map();
  for (const c of conversations) {
    scan.set(c.conversation_id, { pending: c.pending_input_count || 0, state: c.state });
  }
  if (notifFirstScan) {
    notifFirstScan = false;
  } else if (notificationsOn() && document.hidden && !pushSubscribed) {
    const fired = [];
    for (const c of conversations) {
      let prev = notifSeen.get(c.conversation_id);
      if (!prev) {
        // A first appearance seeds only — except a conversation that arrives
        // already failed (2026-12-10): an alarm card has no earlier state to
        // change from and must still notify (twin of NotificationPlanner.plan).
        if (c.state !== 'failed') continue;
        prev = { state: '', pending: c.pending_input_count || 0 };
      }
      const tag = 'pa-' + c.conversation_id;
      if ((c.state === 'awaiting_input' && prev.state !== 'awaiting_input') ||
          ((c.pending_input_count || 0) > prev.pending)) {
        const lines = conversationLines(c);
        fired.push({ url: './#c=' + c.conversation_id, head: 'Needs You — ' + lines.title,
          title: 'Needs You — ' + lines.title,
          body: lines.nextAction || 'Open the inbox to answer.', tag: tag });
      } else if (c.state === 'done' && prev.state !== 'done') {
        const lines = conversationLines(c);
        // Leading producer [pa assert] lines are plumbing, never a toast
        // (2026-10-04): same strip the card seams apply.
        fired.push({ url: './#c=' + c.conversation_id, head: 'Ready — ' + lines.title,
          title: 'Ready — ' + lines.title,
          body: firstSentence(stripInternalLogLines(c.result_summary) || 'Ready.'), tag: tag });
      } else if (c.state === 'failed' && prev.state !== 'failed') {
        const lines = conversationLines(c);
        // Same marker-clean rule as the done branch: a markdown-heavy
        // result_summary must not leak ** or - into the toast. plainAnswerSnippet,
        // not firstSentence — its ':'-clamp would cut a failure like
        // "quota exceeded: 429" down to "quota exceeded".
        fired.push({ url: './#c=' + c.conversation_id, head: 'Didn’t work — ' + lines.title,
          title: 'Didn’t work — ' + lines.title,
          body: c.result_summary ? plainAnswerSnippet(stripInternalLogLines(c.result_summary)) : 'Open the inbox for details.', tag: tag });
      }
    }
    // One row per conversation, each with its own tag and tap target; the OS
    // folds them under one collapsed group (WhatsApp-style).
    for (const n of fired.slice(0, 6)) showNotif(n.title, n.body, n.tag, n.url);
  }
  notifSeen.clear();
  for (const [id, seen] of scan) notifSeen.set(id, seen);
}

// ---------------------------------------------------------------------------
// The plain-language state vocabulary (E7) — this is the whole mapping table
// and nothing else maps states to words.
// ---------------------------------------------------------------------------

/**
 * The ledger's nine states, mapped to the words the operator thinks in — the
 * TASK-level word (a turn inside a conversation, the triage row). The state
 * MACHINE vocabulary never renders raw (operator brief). Keys and words equal
 * src/ledger.ts TASK_STATE_LABELS (pinned by src/tests/sync-twins.test.ts and
 * src/tests/unknown-state-word.test.ts); stateWord shows WAITING_SUBSTATE_TEXT,
 * the same three words, for the pre-run states.
 * A state outside them renders UNKNOWN_STATE_TEXT and is logged once, never a
 * word that claims progress (operator decision 2026-11-10). A THREAD's word is
 * never derived here: the server sends its status token (THREAD_STATUS_TEXT).
 */
const STATE_TEXT = {
  received: 'Recorded',
  transcribing: 'Transcribing',
  routed: 'Routed',
  running: 'Running',
  awaiting_input: 'Needs You',
  transcribe_failed: 'Couldn’t hear that',
  done: 'Done',
  failed: 'Didn’t work',
  cancelled: 'Cancelled',
};
const UNKNOWN_STATE_TEXT = 'Unknown';

/**
 * The thread status words (thread lifecycle, 2026-09-17). The SERVER derives a
 * conversation's status token (src/thread-status.ts); this table only maps the
 * token to its word. Keys and words are pinned byte-equal to
 * THREAD_STATUS_WORDS by src/tests/sync-twins.test.ts — no client copy of the
 * derivation exists.
 */
const THREAD_STATUS_TEXT = {
  needs_you: 'Needs You',
  recorded: 'Recorded',
  transcribing: 'Transcribing',
  routed: 'Routed',
  delayed: 'Delayed',
  failed: 'Failed',
  running: 'Running',
  ready: 'Ready',
  viewed: 'Viewed',
  waiting: 'Waiting',
  scheduled: 'Scheduled',
  concluded: 'Concluded',
  cancelled: 'Cancelled',
  done: 'Done',
};

/** Scheduled-visibility (2026-11-04): client twin of thread-status.ts's
 *  DELAYED_WINDOW_MS (pinned 900000 by steer-queue-ui.test.ts). A stale
 *  pre-running member with no busy sibling, or an armed scheduled callback
 *  whose next check is this far overdue, reads Delayed. */
const DELAYED_WINDOW_MS = 15 * 60 * 1000;

/** Statuses a row's long-press sheet treats as in-flight — Stop is offered.
 *  'waiting' counts: a parked ask sits on a live member that can still be
 *  cancelled (when the parked signal was only a stored next_action the sheet's
 *  Stop simply finds nothing to cancel). 'delayed' counts too (scheduled-
 *  visibility 2026-11-04): a stale pre-running task stays cancellable, so
 *  flipping its chip from routed to delayed must not drop the Stop affordance.
 *  'scheduled' stays OUT — an armed callback has nothing in-flight to stop. */
const ACTIVE_STATUSES = ['running', 'recorded', 'transcribing', 'routed', 'needs_you', 'waiting', 'delayed'];
/** Thread statuses with nothing left to cancel (thread lifecycle). */
const TERMINAL_STATUSES = ['viewed', 'concluded', 'cancelled', 'done'];

/**
 * Waiting substates (status-model design, vi-84aa5bf5085e): a task that has
 * landed but has no worker yet. Only three of the design's four rows are
 * derivable from the list summary — 'received' covers both a typed task
 * fresh off creation and a voice task just back from transcribing, and the
 * API exposes no signal to tell those apart, so both render as 'Recorded'
 * rather than guessing.
 */
const WAITING_SUBSTATE_TEXT = { received: 'Recorded', transcribing: 'Transcribing', routed: 'Routed' };

/**
 * The Running substate word from a worker's task.progress `step` payload.
 * Workers signal planning/building/verifying by starting their step with
 * that word (task_telemetry.py --step); 'started' is the default first
 * checkpoint and is NOT surfaced as a phase — a running row reads plain
 * 'Running' until a substantive substate arrives. Anything else is
 * untagged progress — plain 'Running'.
 */
function phaseFromStep(step) {
  if (typeof step !== 'string' || !step) return null;
  const m = /^(planning|building|verifying)\b/i.exec(step);
  return m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : null;
}

/** The most recent task.progress step for a task's own event log (conversation
 *  header substate — the list summary's precomputed latest_step is only
 *  populated by the list endpoint, not the conversation-detail one). */
function latestProgressStep(task) {
  const events = (task && task.events) || [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e && e.kind === 'task.progress' && e.payload && typeof e.payload.step === 'string'
      && !e.payload.step.startsWith('Still working \u2014 ')) {
      return e.payload.step;
    }
  }
  return null;
}

/**
 * The task-level state word. `step` is the latest task.progress step, used
 * only for 'running'. Returns { text, accent } — accent is true for exactly
 * one state, "Needs You".
 */
function stateWord(state, step) {
  if (state === 'awaiting_input') return { text: STATE_TEXT.awaiting_input, accent: true };
  if (state === 'running') return { text: phaseFromStep(step) || STATE_TEXT.running, accent: false };
  if (Object.prototype.hasOwnProperty.call(WAITING_SUBSTATE_TEXT, state)) {
    return { text: WAITING_SUBSTATE_TEXT[state], accent: false };
  }
  if (Object.prototype.hasOwnProperty.call(STATE_TEXT, state)) return { text: STATE_TEXT[state], accent: false };
  // An unrecognised state (a newer server ahead of this shell) is never shown
  // as progress: it reads UNKNOWN_STATE_TEXT and is logged once per state per
  // page. The seen-set lives on the function itself, so source-sliced test
  // sandboxes need no extra collaborator.
  const logged = stateWord.unknownLogged || (stateWord.unknownLogged = new Set());
  if (!logged.has(state)) {
    logged.add(state);
    console.warn('[voice-inbox] unrecognised task state:', state);
  }
  return { text: UNKNOWN_STATE_TEXT, accent: false };
}

/**
 * The conversation-detail header word: the server's thread status word, with
 * the running phase appended ("Running · Verifying"). Returns { text, tone }.
 */
function conversationHeaderWord(conv) {
  const text = threadStatusWord(conv);
  if (conv.status === 'running') {
    const tasks = conv.tasks || [];
    // WP-6: the phase comes from the newest RUNNING member — the newest task
    // outright may be a cancelled/done sibling sitting on top of live work.
    let runningTask = tasks[tasks.length - 1];
    for (let i = tasks.length - 1; i >= 0; i--) {
      if (tasks[i] && tasks[i].state === 'running') { runningTask = tasks[i]; break; }
    }
    const phase = phaseFromStep(latestProgressStep(runningTask));
    return { text: phase ? text + ' · ' + phase : text, tone: statusToneClass(conv.status) };
  }
  return { text, tone: statusToneClass(conv.status) };
}

/** A thread's status word: the server's token through THREAD_STATUS_TEXT. A
 *  row with no token (an older server mid-deploy, or a hidden thread reached
 *  through Older conversations) falls back to its newest task's word. */
function threadStatusWord(conv) {
  if (conv && Object.prototype.hasOwnProperty.call(THREAD_STATUS_TEXT, conv.status)) {
    return THREAD_STATUS_TEXT[conv.status];
  }
  return stateWord(conv ? conv.state : '').text;
}

/** The four tones, not one colour per status: attention, problem, neutral,
 *  muted — styles.css `.state.status-*`. 'waiting' is deliberately the
 *  quietest live tone: a parked ask reads dimmer than a live Needs You. */
function statusToneClass(status) {
  if (status === 'needs_you' || status === 'ready') return 'status-attention';
  if (status === 'failed') return 'status-problem';
  if (status === 'waiting' || status === 'viewed' || status === 'concluded' || status === 'cancelled' || status === 'done') return 'status-muted';
  return 'status-neutral';
}

/**
 * The list row's status-spine class (UI redesign phase 1, WP2) — the 3px
 * bar's state colour as a `.row-spine-*` class on the row button, styled in
 * styles.css: accent = Needs You / Ready, pulsing accent = Running /
 * Transcribing, dim = Waiting / Recorded / Viewed / Failed (a failed row
 * keeps its own ring; the dim bar just says "not needing you"), hairline =
 * the settled history (Routed / Done / Concluded / Cancelled). Unknown or
 * absent status renders no spine rather than guessing.
 */
function spineClass(status) {
  if (status === 'needs_you' || status === 'ready') return ' row-spine-you';
  if (status === 'running' || status === 'transcribing') return ' row-spine-run';
  if (status === 'waiting' || status === 'recorded' || status === 'viewed' || status === 'failed') return ' row-spine-wait';
  if (status === 'routed' || status === 'done' || status === 'concluded' || status === 'cancelled') return ' row-spine-done';
  return '';
}

function isTerminal(taskState) { return TERMINAL_STATES.includes(taskState); }

// ---------------------------------------------------------------------------
// Formatting helpers (E8)
// ---------------------------------------------------------------------------

function relativeTime(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return String(iso ?? '');
  const diff = Date.now() - t;
  if (diff < 45000) return 'just now';
  const mins = Math.round(diff / 60000);
  if (mins < 60) return mins + ' min ago';
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours + 'h ago';
  if (hours < 48) return 'yesterday';
  return new Date(t).toLocaleDateString();
}

/**
 * The row's time-chip label — '6m', '1h', '2d' — no "ago", no state word:
 * the chip's own icon (created vs updated) already says which timestamp it
 * is, so the text stays down to the number.
 */
function compactAge(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const mins = Math.round(Math.max(0, Date.now() - t) / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return mins + 'm';
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours + 'h';
  return Math.round(hours / 24) + 'd';
}

/**
 * Returns the status detail text with age suffix, or empty string if not present.
 * Format: "detail text · 3m" (reuses compactAge for the age).
 */
function statusDetailText(detail) {
  if (!detail || typeof detail !== 'object' || !detail.text || typeof detail.text !== 'string' || !detail.text.trim()) {
    return '';
  }
  const age = compactAge(detail.since);
  return detail.text + (age ? ' \u00b7 ' + age : '');
}

/** Spoken length, for the working block: '45s', '5 minutes', '1h 12m'. */
function duration(ms) {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return secs + 's';
  const mins = Math.round(secs / 60);
  if (mins < 60) return mins + (mins === 1 ? ' minute' : ' minutes');
  const hours = Math.floor(mins / 60);
  return hours + 'h ' + (mins - hours * 60) + 'm';
}

/** The conversation's compact summary line: the answer's first sentence. */
/**
 * Strip markdown markers FIRST, then detect the sentence end — matching on
 * raw markdown let "domains.**" fail the [.!?](\s|$) test and run the whole
 * match out to the 180-char cap (2026-09-09 follow-up). ':' also terminates
 * a sentence when followed by whitespace (never mid-time, "9:00", since that
 * colon is followed by a digit, not whitespace) but is dropped from the
 * returned text — a trailing colon reads as if the sentence got cut off.
 */
function firstSentence(text) {
  const s = stripInlineMarkers(String(text || '')).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const m = /^(.{1,180}?[.!?:])(\s|$)/.exec(s);
  let head = m ? m[1] : s;
  if (head.endsWith(':')) head = head.slice(0, -1);
  return head.length > 180 ? head.slice(0, 177).replace(/\s+\S*$/, '') + '…' : head;
}

/** Result copy renders as paragraphs; a blank line is the only separator. */
function paragraphs(text) {
  return String(text || '').split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p.length > 0);
}

// ---------------------------------------------------------------------------
// Answer rendering (WP answer-render, 2026-09-09) — a deterministic,
// no-innerHTML renderer for result_summary / answer text: single newlines
// become <br> (never a collapsed space), an embedded numbered/bulleted run
// promotes to a real <ol>/<ul>, **bold**/*em*/_em_ render, a leading markdown
// heading demotes to a bold lead line, and bare https:// links render as
// <a rel="noopener">. Every node is built with h()/document.createTextNode.
// ---------------------------------------------------------------------------

/**
 * Enumerator match for the list-splitting rule: `1)`, `1.`, `-`, `•` or `*`
 * counts only at the start of the text or immediately after sentence
 * punctuation (. ! ? :) plus whitespace, and only when followed by
 * whitespace itself — this is what keeps "about 13 km" or "6:30-7:30 PM"
 * from being mistaken for a list marker, and "**bold**" from being mistaken
 * for a bullet (the second `*` isn't whitespace).
 */
function findEnumerators(text) {
  const re = /(?:^|(?<=[.!?:]\s))(?:(\d{1,3})[.)]|[-•*])\s+/g;
  const out = [];
  let m;
  while ((m = re.exec(text))) out.push({ start: m.index, end: re.lastIndex, ordered: m[1] !== undefined });
  return out;
}

/**
 * Splits a paragraph's raw text into a lead line plus 2+ list items when the
 * enumerator rule fires at least twice; otherwise null (render as prose).
 * Each item's text runs to the next enumerator, or to the end of the
 * paragraph for the last item — a long final item (any trailing prose folds
 * into it) is the accepted shape of this mechanical split, not a bug.
 */
function splitList(text) {
  const marks = findEnumerators(text);
  if (marks.length < 2) return null;
  const ordered = marks[0].ordered;
  const lead = text.slice(0, marks[0].start).trim();
  const items = marks
    .map((mk, i) => text.slice(mk.end, i + 1 < marks.length ? marks[i + 1].start : text.length).trim())
    .filter((s) => s.length > 0);
  return items.length >= 2 ? { lead, items, ordered } : null;
}

/**
 * Line-start dash item split, mirroring answer-shapes.js's
 * answerLineDashSplit (t-311/D2): a literal `- ` at column 0 of its line is
 * unambiguous, so plainParagraphText tries this FIRST, same as
 * classifyBlock — otherwise a bold-label lead line (never matching
 * findEnumerators' lookbehind) followed by a dash item that itself ends in
 * sentence punctuation folds the label and item 1 into the lead, with a
 * literal `- ` left sitting inside the flattened snippet text.
 */
const LINE_DASH_ITEM_RE = /^-\s/;
function lineDashSplit(para) {
  const lines = para.split('\n');
  let firstIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (LINE_DASH_ITEM_RE.test(lines[i])) { firstIdx = i; break; }
  }
  if (firstIdx === -1) return null;
  const lead = lines.slice(0, firstIdx).join('\n').trim();
  const items = [];
  for (let i = firstIdx; i < lines.length; i++) {
    if (LINE_DASH_ITEM_RE.test(lines[i])) items.push(lines[i].replace(LINE_DASH_ITEM_RE, '').trim());
    else if (items.length) items[items.length - 1] += '\n' + lines[i].trim();
  }
  return items.length ? { lead, items, ordered: false } : null;
}

/**
 * [label](url) markdown links. The URL group matches ANY scheme (one level of
 * balanced parens, so `javascript:alert(1)` matches whole); whether it becomes
 * an anchor is decided in parseInlineText — only http(s) URLs do (vi-695d2f20baa8:
 * any other scheme renders its LABEL text instead of the raw `[…](…)` syntax).
 * Bare-URL detection stays http(s)-only (extractLinks below). The paren is the
 * URL delimiter, so no trailing-punctuation trimming happens here (that is
 * extractLinks' job for bare URLs); the label renders as plain text.
 */
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;
function extractMarkdownLinks(text) {
  MARKDOWN_LINK_RE.lastIndex = 0;
  const out = [];
  let last = 0, m;
  while ((m = MARKDOWN_LINK_RE.exec(text))) {
    if (m.index > last) out.push({ link: false, text: text.slice(last, m.index) });
    out.push({ link: true, href: m[2], text: m[1] });
    last = MARKDOWN_LINK_RE.lastIndex;
  }
  if (last < text.length) out.push({ link: false, text: text.slice(last) });
  return out;
}

/** Bare-URL detector: trims trailing sentence punctuation off the match. */
function extractLinks(text) {
  const re = /https?:\/\/[^\s<>()"']+/g;
  const out = [];
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ link: false, text: text.slice(last, m.index) });
    let url = m[0];
    let trail = '';
    while (url.length && /[.,;:!?)\]]$/.test(url)) { trail = url.slice(-1) + trail; url = url.slice(0, -1); }
    out.push({ link: true, href: url, text: url });
    if (trail) out.push({ link: false, text: trail });
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ link: false, text: text.slice(last) });
  return out;
}

/** Word-bounded single star or underscore emphasis: balanced markers only, applied to plain (non-bold, non-link) text. */
const EMPHASIS_RE = /(^|[\s(])([*_])(?!\2)(\S(?:.*?\S)?)\2(?=[\s).,;:!?]|$)/g;
function splitEmphasis(text) {
  const out = [];
  let last = 0, m;
  EMPHASIS_RE.lastIndex = 0;
  while ((m = EMPHASIS_RE.exec(text))) {
    const start = m.index + m[1].length;
    if (start > last) out.push({ em: false, text: text.slice(last, start) });
    out.push({ em: true, text: m[3] });
    last = m.index + m[0].length;
    EMPHASIS_RE.lastIndex = last;
  }
  if (last < text.length) out.push({ em: false, text: text.slice(last) });
  return out;
}

/** Anchor target policy (WP-2, 2026-11-13): same-origin http(s) links navigate
 *  in place — the Android APK's WebView keeps app-host navigations inside the
 *  app (MainActivity.shouldOverrideUrlLoading), and target=_blank would bounce
 *  them to the system browser whose storage is not the app's (onCreateWindow).
 *  Every other origin keeps target=_blank (external links open outside). */
function linkTargetFor(href) {
  try {
    return new URL(href, location.href).origin === location.origin ? undefined : '_blank';
  } catch (e) {
    return '_blank';
  }
}

/**
 * Inline markdown for one line of answer text: **bold** -> <strong>, single
 * a single star or underscore pair -> <em> (word-bounded, balanced),
 * [label](url) -> <a> (http(s) hrefs only — any other scheme, file:/javascript:/
 * data:/relative, renders its LABEL text only so the URL never reaches the DOM;
 * vi-695d2f20baa8), bare https:// -> <a>. A stray unbalanced ** is stripped
 * rather than shown; a stray unbalanced single star or underscore is left as a
 * literal character.
 */
function parseInlineText(raw) {
  const boldRe = /\*\*([^*]+?)\*\*/g;
  const segments = [];
  let last = 0, m;
  while ((m = boldRe.exec(raw))) {
    if (m.index > last) segments.push({ bold: false, text: raw.slice(last, m.index) });
    segments.push({ bold: true, text: m[1] });
    last = boldRe.lastIndex;
  }
  if (last < raw.length) segments.push({ bold: false, text: raw.slice(last) });

  const nodes = [];
  for (const seg of segments) {
    if (seg.bold) {
      // Bare URLs inside bold still become tappable anchors: a bolded link
      // (e.g. **https://...**) must not be "wasted" as non-tappable text.
      // Markdown [label](url) links inside bold stay literal (safety: the
      // label could hide the URL) - see vi-695d2f20baa8.
      if (/\[[^\]]*\]\([^)]*\)/.test(seg.text)) {
        nodes.push(h('strong', null, seg.text));
        continue;
      }
      for (const p of extractLinks(seg.text)) {
        if (p.link) { nodes.push(h('strong', null, h('a', { href: p.href, target: linkTargetFor(p.href), rel: 'noopener' }, p.text))); continue; }
        nodes.push(h('strong', null, p.text));
      }
      continue;
    }
    const plain = seg.text.split('**').join(''); // stray unbalanced **, stripped not shown
    for (const part of extractMarkdownLinks(plain)) {
      if (part.link && /^https?:\/\//i.test(part.href)) { nodes.push(h('a', { href: part.href, target: linkTargetFor(part.href), rel: 'noopener' }, part.text)); continue; }
      if (part.link) { nodes.push(document.createTextNode(part.text)); continue; }
      for (const p2 of extractLinks(part.text)) {
        if (p2.link) { nodes.push(h('a', { href: p2.href, target: linkTargetFor(p2.href), rel: 'noopener' }, p2.text)); continue; }
        for (const em of splitEmphasis(p2.text)) nodes.push(em.em ? h('em', null, em.text) : document.createTextNode(em.text));
      }
    }
  }
  return nodes.length ? nodes : [document.createTextNode('')];
}

/** One paragraph/list-item's text: single \n as <br> (never collapsed to a space), then inline markdown per line. */
function renderLines(text) {
  const lines = text.split('\n');
  const out = [];
  lines.forEach((line, i) => {
    if (i > 0) out.push(h('br'));
    out.push(...parseInlineText(line));
  });
  return out;
}

/**
 * The answer component registry (2026-09-11): public/answer-shapes.js
 * classifies each answer block; these renderers draw it. The kind set is the
 * classifier's vocabulary — a kind added there without a renderer here falls
 * through to prose in the dispatch below. renderParagraphInto is gone: its
 * heading branch became renderHeadingBlock, its list branch renderListBlock,
 * its prose branch renderProseBlock (it had no other caller).
 */
const ANSWER_COMPONENTS = {
  code: renderCodeBlock,
  'raw-html': renderRawHtmlBlock,
  'attach-image': renderAttachImageBlock,
  draft: renderDraftBlock,
  table: renderTableBlock,
  'label-value': renderLabelValueBlock,
  heading: renderHeadingBlock,
  list: renderListBlock,
  prose: renderProseBlock,
};

/** Max label-value/heading re-dispatch depth (pathological-nesting guard). */
const ANSWER_MAX_DEPTH = 2;

function renderBlocks(blocks, nodes, depth, onParagraphStart, taskId) {
  for (const block of blocks) {
    if (block.kind === 'code' || block.kind === 'raw-html' || block.kind === 'attach-image' || block.kind === 'draft') {
      ANSWER_COMPONENTS[block.kind](block, nodes, depth, taskId);
      continue;
    }
    for (const para of paragraphs(block.text)) {
      const shape = classifyBlock(para);
      if (onParagraphStart) onParagraphStart(shape, para);
      (ANSWER_COMPONENTS[shape.kind] || ANSWER_COMPONENTS.prose)(shape, para, nodes, depth);
    }
  }
}

/**
 * P1: Parse result_structured JSON. Returns the parsed object when it has a
 * valid `type` field, or null on any parse/shape failure (the caller falls
 * through to the markdown path). Unknown fields are allowed (forward-
 * compatible); the server-side validator (task_complete.py) is the strict
 * gate — this client-side parse is a permissive safety check.
 */
function safeParseStructured(text) {
  if (!text) return null;
  try {
    const data = JSON.parse(text);
    if (data && typeof data.type === 'string') return data;
  } catch (e) { /* fall through to markdown */ }
  return null;
}

/**
 * AI-234 chips fix (2026-09-15): tasks.suggested_items is a TEXT column — the
 * API delivers the raw JSON string, so Array.isArray(task.suggested_items) was
 * false for every row and the chips never rendered. Parse it here the same
 * permissive way safeParseStructured does; a string[] of non-empty labels or
 * [] on any failure (fail-closed: no chips, answer untouched).
 */
/** Chips are for the newest answered turn: a 'done' conversation is exactly
 *  when the answer has just landed and a quick reply is useful (gating on a
 *  non-terminal conversation hid them until after the operator had already
 *  replied). Failed/cancelled conversations and superseded turns get none. */
function chipsStillOffered(task, conv) {
  if (task.state !== 'done') return false;
  if (conv.state === 'failed' || conv.state === 'cancelled') return false;
  return !conv.latest_task_id || conv.latest_task_id === task.task_id;
}

function suggestedItemLabels(task) {
  const raw = task.suggested_items;
  if (Array.isArray(raw)) return raw.filter((s) => typeof s === 'string' && s.trim());
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string' && s.trim()) : [];
  } catch (e) { return []; }
}

/**
 * P1: Minimal structured-data fallback renderer. Renders items as labeled
 * blocks — a heading per item, attributes as a definition list. It stays the
 * renderer for UNKNOWN types only — every declared type has a dedicated
 * renderer now (comparison P2, form-set P4, listing/guide/summary P5). For
 * form-set it is also the safety net: a malformed `steps` payload (the
 * renderer's normaliser rejects it) still prints each step's label as a
 * readable list instead of a blank card. Hardened past the server validator:
 * a corrupt result_structured row (direct ledger write, a worker bypassing
 * task_complete.py, forward-compat shape drift) must never throw inside
 * renderTurnContent — one bad row would blank the whole conversation view.
 * form-set rows carry `steps`, not `items` — each step's `prompt`/`title`
 * is its block label.
 */
function renderStructuredFallback(data) {
  const nodes = [];
  if (data && typeof data.title === 'string' && data.title) {
    nodes.push(h('p', { class: 'answer' }, h('strong', null, data.title)));
  }
  if (data && typeof data.recommendation === 'string' && data.recommendation) {
    nodes.push(h('p', { class: 'answer' }, data.recommendation));
  }
  const items = Array.isArray(data.items) ? data.items
    : (Array.isArray(data.steps) ? data.steps : []);
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const itemNodes = [];
    const label = typeof item.name === 'string' ? item.name
      : (typeof item.prompt === 'string' ? item.prompt
      : (typeof item.title === 'string' ? item.title : ''));
    if (label) itemNodes.push(h('p', { class: 'answer' }, h('strong', null, label)));
    if (item.attributes && typeof item.attributes === 'object' && !Array.isArray(item.attributes)) {
      const dl = h('dl', { class: 'struct-attrs' });
      for (const [key, value] of Object.entries(item.attributes)) {
        dl.append(h('dt', null, key), h('dd', null, String(value)));
      }
      itemNodes.push(dl);
    }
    if (itemNodes.length) nodes.push(h('div', { class: 'struct-item' }, ...itemNodes));
  }
  return nodes;
}

/** The comparison payload's one-line verdict, marker-stripped, or '' — the flat
 *  path's lead line and the tiered path's fallback IN SHORT lead (SPEC §1.1:
 *  the recommendation is the verdict the presentation layer surfaces). */
function structuredLeadText(data) {
  const rec = typeof data.recommendation === 'string' ? data.recommendation.trim() : '';
  return rec ? stripAnswerMarkers(rec) : '';
}

/** Comparison items' attribute rows: the union of every item's keys in
 *  first-seen order. A well-formed comparison carries the same keys per item,
 *  and one shared order is what keeps their ROWS aligned across cards — a
 *  per-item Object.entries order lets two cards drift (SPEC §2.2 asks for
 *  scannable rows; this is what the single-DOM card layout can honour). Keys an
 *  item does not carry are skipped in that card, never rendered as an empty
 *  cell. */
function comparisonAttributeKeys(items) {
  const keys = [];
  for (const item of items) {
    const attrs = item && item.attributes;
    if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) continue;
    for (const key of Object.keys(attrs)) if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** One action control. `call` and `link` are anchors — the platform does the
 *  work (dialer, new tab). `task`, `save` and `share` are buttons wired through
 *  runStructuredAction (P3): the handler needs the control itself (a one-shot
 *  disable; a save toggle that rewrites its own label), so the button is built
 *  first and the listener attached to it — an h() onclick attr closure cannot
 *  see the element it sits on. An action with no label, an unknown kind, or a
 *  missing target field renders NOTHING: a control that swallows a tap, or an
 *  anchor with href="tel:undefined", is worse than no control. So does a
 *  `share` action on a device with no navigator.share — the conversation share
 *  sheet's own rule. `itemLabel` names the item the action belongs to — five
 *  cards each carrying "View listing" are five identical links to a screen
 *  reader, so the accessible name carries the item (WCAG 2.5.3 keeps the
 *  visible label). */
function renderActionButton(action, task, itemLabel) {
  // `label` is the DISPLAY label: a save action whose item is already saved
  // shows the saved state instead of the worker's own label, and the
  // accessible name follows the visible text. applySavedLabel() draws the same
  // pair after a toggle.
  let label = typeof action.label === 'string' ? action.label.trim() : '';
  if (!label) return null;
  if (action.kind === 'save' && isItemSaved(task, itemLabel)) label = SAVED_LABEL;
  const aria = itemLabel ? { 'aria-label': label + ', ' + itemLabel } : {};
  if (action.kind === 'call' && typeof action.value === 'string' && action.value.trim()) {
    return h('a', { class: 'act act-quiet cmp-act', href: 'tel:' + action.value.trim(), ...aria }, label);
  }
  // A link action's url must be http(s) — the same scheme rule the markdown
  // renderer keeps (javascript:/data: stay literal text there). The server
  // validator checks label+kind only (C9), so a javascript: url would
  // otherwise become an executable anchor in the app's own origin.
  if (action.kind === 'link' && typeof action.url === 'string' && /^https?:\/\//i.test(action.url.trim())) {
    return h('a', {
      class: 'act act-quiet cmp-act', href: action.url.trim(),
      target: linkTargetFor(action.url.trim()), rel: 'noopener', ...aria,
    }, label);
  }
  if (action.kind === 'share' && !navigator.share) return null;
  if (action.kind === 'task' || action.kind === 'save' || action.kind === 'share') {
    const control = h('button', { class: 'act act-quiet cmp-act', type: 'button', ...aria }, label);
    control.addEventListener('click', () => runStructuredAction(action, task, control, itemLabel));
    return control;
  }
  return null;
}

/** The action row's controls, in declaration order; [] when there are none
 *  (the caller then adds no row at all). */
function renderActionButtons(actions, task, itemLabel) {
  const list = Array.isArray(actions) ? actions : [];
  const nodes = [];
  for (const action of list) {
    if (!action || typeof action !== 'object') continue;
    const control = renderActionButton(action, task, itemLabel);
    if (control) nodes.push(control);
  }
  return nodes;
}

/**
 * Named-item stores (P3, generalized P5): ONE localStorage key per store
 * holding `{ "<task_id>": ["<item name>", …] }`, the readMarks idiom (one key,
 * one JSON object, permissive parse, bounded). `vi.saved` is the save action's
 * bookmark store; `vi.guide.done` is the guide view's checked-step store —
 * same shape, different key. Keyed by task because the marks belong to the
 * answer they came from, and by the item's NAME because that is the row's
 * identity — the same string the chip anchor and the accessible name carry.
 * Every access is try/catch: private mode throws on localStorage, and a mark
 * must never break a render. A corrupt value fails closed to {} — the
 * operator can lose marks, never the answer.
 */
const LS_SAVED = 'vi.saved';
/** The guide view's checked-step store, same name-list shape as vi.saved. */
const LS_GUIDE_DONE = 'vi.guide.done';
/** A saved save-button's visible label; the render path and the in-place toggle
 *  both draw from this one constant. */
const SAVED_LABEL = 'Saved ✓';
/** Store bound PER KEY — readMarks' 200-entry cap (`vi-<hex>` task keys are
 *  non-numeric, so insertion order holds). */
const NAME_STORE_MAX_TASKS = 200;

function nameStore(lsKey) {
  try {
    const raw = JSON.parse(localStorage.getItem(lsKey) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

/** One task's marked names; a value that is not a string array reads as none
 *  (the same fail-closed rule as the store itself). */
function nameStoreList(store, taskId) {
  const list = store ? store[taskId] : null;
  return Array.isArray(list) ? list.filter((name) => typeof name === 'string' && name) : [];
}

/** Is this name marked for this task in this store? False without a task id
 *  or a name — the two halves of the store key (never a shared '' entry). */
function nameStoreHas(lsKey, task, itemLabel) {
  if (!task || !task.task_id || !itemLabel) return false;
  return nameStoreList(nameStore(lsKey), task.task_id).includes(itemLabel);
}

/**
 * Flip one name's marked state in a store and persist it. Returns the NEW
 * state (true = marked), or null when there is nothing to key on or the write
 * failed — the caller then leaves the control alone rather than showing a
 * state that never reached storage. `seed` carries the payload's own marks
 * (the guide's `done: true` steps): while the task has NO stored list the
 * toggle applies to the seed instead of to an empty list, and whenever the
 * payload carries defaults an emptied list stays kept as [] — a deleted key
 * would re-seed the same defaults on the next render, resurrecting every
 * step the operator unchecked. Once the task's key exists the store is
 * authoritative; the seed is never consulted again (the operator's own marks
 * outrank a regenerated payload's claim). Removing the last name drops the
 * key only for stores with no payload defaults — the store never accumulates
 * empty arrays it has no use for.
 */
function toggleNameInStore(lsKey, task, itemLabel, seed) {
  if (!task || !task.task_id || !itemLabel) return null;
  const store = nameStore(lsKey);
  const has = Object.prototype.hasOwnProperty.call(store, task.task_id);
  // `seed` is the payload's own marks — the guide's `done: true` steps. It
  // applies only while the task has no stored list (once the store has an
  // entry, the operator's marks are authoritative and the seed is never
  // consulted again). A payload WITH defaults also keeps an emptied list:
  // deleting the key would re-seed the same defaults next render and
  // resurrect every step the operator unchecked — an explicit [] IS the
  // answer. With no defaults (vi.saved passes nothing) an emptied list
  // drops its key, so the store never accumulates empty arrays it has no
  // use for.
  const seeded = Array.isArray(seed) && seed.length > 0;
  const list = has ? nameStoreList(store, task.task_id) : (seeded ? seed : []);
  const marked = !list.includes(itemLabel);
  const next = marked ? list.concat(itemLabel) : list.filter((name) => name !== itemLabel);
  if (next.length || seeded) store[task.task_id] = next;
  else delete store[task.task_id];
  const keys = Object.keys(store);
  if (keys.length > NAME_STORE_MAX_TASKS) {
    for (const k of keys.slice(0, keys.length - NAME_STORE_MAX_TASKS)) delete store[k];
  }
  try { localStorage.setItem(lsKey, JSON.stringify(store)); } catch { return null; }
  return marked;
}

/** Is this item already saved? False without a task id or an item name — the
 *  two halves of the store key (never a shared '' entry). */
function isItemSaved(task, itemLabel) {
  return nameStoreHas(LS_SAVED, task, itemLabel);
}

/** The save action's toggle: vi.saved with no seed — an item defaults to
 *  unsaved, so an emptied task list drops its key. */
function toggleSavedItem(task, itemLabel) {
  return toggleNameInStore(LS_SAVED, task, itemLabel);
}

/** Rewrite a save button in place after a toggle — its label and its accessible
 *  name, exactly the pair the render path draws (the conversation body rebuilds
 *  the whole turn log on a signature change, so the two paths must agree). */
function applySavedLabel(control, action, itemLabel, saved) {
  const label = saved ? SAVED_LABEL
    : (typeof action.label === 'string' ? action.label.trim() : '');
  control.replaceChildren(label);
  if (itemLabel) control.setAttribute('aria-label', label + ', ' + itemLabel);
}

/**
 * P3: the three action kinds that need app wiring, behind the P2 seam — the
 * same three kinds renderActionButton builds as buttons. `control` is the
 * button that was tapped and `itemLabel` the item it belongs to. Every branch
 * ends in feedback (a notice, a label change or a disabled control): SPEC §3.2
 * allows no silent tap.
 */
function runStructuredAction(action, task, control, itemLabel) {
  if (action.kind === 'task') return runTaskAction(action, task, control);
  if (action.kind === 'save') return runSaveAction(action, task, control, itemLabel);
  if (action.kind === 'share') return runShareAction(action, task, itemLabel);
}

/**
 * A `task` action (SPEC §3.3): the NEXT TURN of the answer's own conversation.
 * The operator tapped a work order off an answer, so it travels exactly like a
 * typed reply: `continuesTaskId` names the answer's task, and the new turn
 * carries the conversation's history, lands in the conversation's topic and
 * runs under the standing work order. It must NOT ride `feedback_about`
 * (2026-12-05, vi-9f4273f7a5b4): that marker is the operator's "Give feedback"
 * capture, and since the 2026-10-25 feedback-turn contract every turn carrying
 * it reaches the worker as a problem report with a diagnose-don't-do order,
 * titled "Feedback: …" and routed on its text alone. No pollRoute/awaitRoute
 * either — the operator is reading the answer and must not be navigated away
 * from it. One-shot: the control disables on tap (a double-tap must not create
 * two tasks) and re-enables only on failure, where a retry is real.
 */
async function runTaskAction(action, task, control) {
  const prompt = typeof action.prompt === 'string' && action.prompt.trim()
    ? action.prompt.trim()
    : (typeof action.label === 'string' ? action.label.trim() : '');
  if (!prompt) return; // unreachable: renderActionButton drops a label-less action
  control.disabled = true;
  try {
    await createTask({ text: prompt, continuesTaskId: task.task_id });
    showNotice('Sent.');
  } catch (e) {
    control.disabled = false;
    if (e.status !== 401) showNotice('Could not send: ' + e.message);
  }
}

/**
 * A `save` action: bookmark the item locally — the PLAN's decision, no server
 * round-trip and no new column (cross-device sync would need both). The control
 * toggles: a second tap removes the bookmark.
 */
function runSaveAction(action, task, control, itemLabel) {
  const saved = toggleSavedItem(task, itemLabel);
  if (saved === null) { showNotice('Could not save that.'); return; }
  applySavedLabel(control, action, itemLabel, saved);
  showNotice(saved ? 'Saved.' : 'Removed.');
}

/**
 * A `share` action: hand the item to the OS share sheet. The control only
 * exists where `navigator.share` does — renderActionButton drops it otherwise,
 * the answer-card share idiom — so there is no fallback branch here. The URL is
 * the app itself: this PWA keeps one URL for every view (views are history
 * entries on the same URL), so there is no per-answer deep link to share. A
 * dismissal is the operator's own choice, never a failure notice.
 */
async function runShareAction(action, task, itemLabel) {
  const data = task.result_structured ? safeParseStructured(task.result_structured) : null;
  const title = data && typeof data.title === 'string' && data.title.trim()
    ? data.title.trim() : itemLabel;
  try {
    await navigator.share({ title, text: itemLabel, url: location.href });
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    showNotice('Could not share: ' + (e && e.message ? e.message : 'unknown error'));
  }
}

/**
 * Form-set drafts (P4, SPEC §4.1): one localStorage key per task holding the
 * in-flight answers — `vi.formset.<task_id>` → `{ answers, at, done, updatedAt }`.
 * The form widget's own `vi.form.<request_id>` idiom, namespaced so the two
 * never collide. `at` is the VIEW pointer (the step index being shown), kept
 * separately from the answers because the visited path is derived, never
 * stored — a changed answer prunes its own stale trail (SPEC §4.2). `done`
 * marks a submitted set so a re-render shows the completion state instead of
 * the form. File answers persist as NAMES ONLY — the File object lives in
 * `formSetFiles` and dies with the page, so a restored file answer is dropped
 * and the step asks for the attachment again (a re-attach is honest; a
 * phantom filename that submits nothing is not).
 */
const FORMSET_DRAFT_PREFIX = 'vi.formset.';
const FORMSET_DRAFT_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days
/** taskId -> { stepId -> File }: this page's staged uploads for file steps. */
const formSetFiles = new Map();
/** taskId -> render generation: the turn log's teardown/rebuild runs
 *  renderFormSet again on the SAME task — a tap hop armed on the detached
 *  copy must die with it, or a stale timer can submit behind the rebuilt
 *  card's back (a duplicate task the operator never sent). */
const formSetGenerations = new Map();

function formsetDraftKey(taskId) {
  return FORMSET_DRAFT_PREFIX + taskId;
}

/** The stored draft for a task, or null — the vi.saved/vi.form idiom: every
 *  access is try/catch and anything unrecognised reads as no draft. */
function readFormsetDraft(taskId) {
  try {
    const raw = JSON.parse(localStorage.getItem(formsetDraftKey(taskId)) || 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!raw.answers || typeof raw.answers !== 'object' || Array.isArray(raw.answers)) return null;
    return raw;
  } catch { return null; }
}

/** Persist the draft; returns false when the write throws (private mode) so
 *  the caller never claims a save that did not happen. */
function writeFormsetDraft(taskId, draft) {
  try {
    localStorage.setItem(formsetDraftKey(taskId), JSON.stringify(draft));
    return true;
  } catch { return false; }
}

/** Lazy eviction for abandoned drafts — runs once per form-set render, drops
 *  keys older than 30 days (sent drafts too: a done marker is only a UX nicety,
 *  not a record). */
function sweepFormsetDrafts() {
  try {
    const stale = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(FORMSET_DRAFT_PREFIX)) continue;
      const raw = JSON.parse(localStorage.getItem(key) || 'null');
      const at = raw && typeof raw === 'object' && typeof raw.updatedAt === 'number' ? raw.updatedAt : 0;
      if (Date.now() - at > FORMSET_DRAFT_TTL_MS) stale.push(key);
    }
    for (const key of stale) localStorage.removeItem(key);
  } catch { /* a read-only store sweeps nothing */ }
}

/**
 * Normalise a form-set payload into the renderer's step list, or null when
 * the payload cannot safely render (the caller then falls back to
 * renderStructuredFallback, which prints the steps as a readable list — a
 * malformed form-set is a list, never a blank card and never a half-built
 * decision tree; fail-closed like every other store reader).
 * Step fields, both spellings accepted because the SPEC's own example and the
 * shared form-widget schema disagree (C2): the question text is `prompt`
 * first, `title` second; options are `{label, note}` objects or bare strings;
 * `type` defaults to 'choice' (absent = the widget schema's only kind);
 * `locked`/`answer`/`preselected`/`branch` are optional throughout.
 */
function formsetSteps(data) {
  const rawSteps = data && Array.isArray(data.steps) ? data.steps : null;
  if (!rawSteps || !rawSteps.length) return null;
  const steps = [];
  const ids = new Set();
  for (const raw of rawSteps) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const title = typeof raw.prompt === 'string' && raw.prompt.trim() ? raw.prompt.trim()
      : (typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : '');
    // The id must also match the server's declared family — a prototype-named
    // id ('__proto__') would record no answer (the setter ignores strings) and
    // soft-lock the flow on a corrupt row: fail closed to the readable list.
    if (!id || !title || ids.has(id)
        || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) return null;
    ids.add(id);
    const step = {
      id,
      title,
      decide: typeof raw.decide === 'string' && raw.decide.trim() ? raw.decide.trim() : '',
      locked: raw.locked === true,
      type: raw.type === undefined || raw.type === null ? 'choice' : raw.type,
      options: [],
      branch: null,
      answer: typeof raw.answer === 'string' ? raw.answer : '',
      preselected: typeof raw.preselected === 'string' ? raw.preselected : '',
    };
    // Fail-closed on the two shapes the renderer has no lane for: a type
    // outside the four kinds (would render as a broken choice) and a locked
    // step without its answer (would dead-end the flow mid-path).
    if (step.type !== 'choice' && step.type !== 'text' && step.type !== 'confirm'
        && step.type !== 'file') return null;
    if (step.locked && !step.answer) return null;
    if (!step.locked && (step.type === 'choice' || step.type === 'confirm')) {
      // A confirm's options are optional — absent means Yes/No.
      const rawOptions = Array.isArray(raw.options)
        ? raw.options
        : (step.type === 'confirm' ? [{ label: 'Yes' }, { label: 'No' }] : []);
      for (const opt of rawOptions) {
        if (typeof opt === 'string' && opt) step.options.push({ label: opt, note: '' });
        else if (opt && typeof opt === 'object' && typeof opt.label === 'string' && opt.label) {
          step.options.push({ label: opt.label, note: typeof opt.note === 'string' ? opt.note : '' });
        }
      }
      if (!step.options.length) return null;
    }
    // A branch rides on option/answer-keyed steps only — a text or file answer
    // is free-form, so branch keys could never match it.
    if (raw.branch && typeof raw.branch === 'object' && !Array.isArray(raw.branch)
        && (step.type === 'choice' || step.type === 'confirm' || step.locked)) {
      // Null-prototype: '__proto__' (or 'constructor') is a legal option
      // label — on a plain object the write is swallowed and the read hits
      // Object.prototype (truthy → falls through to declaration order), so a
      // valid branch would silently never fire.
      step.branch = Object.create(null);
      for (const [key, target] of Object.entries(raw.branch)) {
        if (typeof target === 'string' && target) step.branch[key] = target;
      }
      if (!Object.keys(step.branch).length) step.branch = null;
    }
    steps.push(step);
  }
  return steps;
}

/**
 * The step to visit after `index`: the step's branch on the recorded answer,
 * else the next step in declaration order. Returns -1 when the flow ends —
 * which includes a branch pointing back at the step itself (a self-target is
 * an end, never a loop; SPEC §4.3/risks: never allow cycles). An unknown or
 * duplicate-id target is a worker typo: resilience says continue in
 * declaration order — the server validator (WP-1) now rejects those payloads
 * outright, this is the second net, not the spec.
 */
function formsetNextIndex(steps, index, answers) {
  const step = steps[index];
  if (!step) return -1;
  const answer = step.locked ? step.answer : answers[step.id];
  if (step.branch && typeof answer === 'string' && answer && step.branch[answer]) {
    const target = step.branch[answer];
    const hit = steps.findIndex((s) => s.id === target);
    if (hit === index) return -1;
    if (hit !== -1) return hit;
  }
  return index + 1 < steps.length ? index + 1 : -1;
}

/**
 * The visited path — a list of step INDEXES derived from the answers, never
 * stored. Stops at the first unanswered step (that is the step to show) or at
 * a revisit (a backward-pointing branch is terminal, so A → B → A ends at the
 * second A; SPEC §4.3/risks). Because the path is derived, changing a prior
 * answer prunes its stale trail automatically — the walk just stops earlier.
 */
function formsetPath(steps, answers) {
  const path = [];
  let index = 0;
  while (index >= 0 && index < steps.length && !path.includes(index)) {
    path.push(index);
    const step = steps[index];
    const answered = step.locked ? Boolean(step.answer)
      : typeof answers[step.id] === 'string' && answers[step.id].length > 0;
    if (!answered) break;
    index = formsetNextIndex(steps, index, answers);
  }
  return path;
}

/**
 * The submitted answers as plain text — the new task's request or the
 * follow-up's text, written the way the operator would have said it. One
 * "Title: value" line per VISITED step (skipped branches never appear);
 * file steps report the attachment's name. Locked steps are included — they
 * are answers too, the worker just made them.
 */
function formsetAnswersText(steps, answers, title, path) {
  const lines = [];
  if (typeof title === 'string' && title.trim()) lines.push(title.trim());
  for (const i of path) {
    const step = steps[i];
    const answer = step.locked ? step.answer : answers[step.id];
    if (typeof answer === 'string' && answer) lines.push(step.title + ': ' + answer);
  }
  return lines.join('\n');
}

/**
 * Submit a completed form-set. `mode` comes from the payload's `submit` —
 * 'create-task' (default) and 'update-conversation': the NEXT TURN of the
 * answer's own conversation via continues (a plain submission, no steer — this
 * is not an interruption); 'save-only': nothing leaves the device, the
 * done-marked draft IS the record (PLAN's localStorage decision; the SPEC's
 * server row is the same deferred enhancement as P3's server-side saved
 * items — a submit-mode that is also unreachable for file sets because a file
 * cannot live in a draft). The two task modes used to differ: 'create-task'
 * rode `feedback_about` as its own conversation until 2026-12-05
 * (vi-9f4273f7a5b4) — that marker is the operator's "Give feedback" capture,
 * and a turn carrying it reaches the worker as a problem report with a
 * diagnose-don't-do order. Returns 'continued' | 'saved' | 'blocked' |
 * 'failed' — the caller maps each to a notice, never a silent tap.
 */
async function submitFormset(mode, steps, answers, data, taskId) {
  // A prior render of this card may already have submitted — a rebuild that
  // landed mid-send restores a pre-done draft and shows a live form, so this
  // copy can still reach Submit. done:true in the draft IS the receipt:
  // re-sending it would file a duplicate task the operator never made.
  if (taskId) {
    const prior = readFormsetDraft(taskId);
    if (prior && prior.done === true) return mode === 'save-only' ? 'saved' : 'continued';
  }
  const path = formsetPath(steps, answers);
  const files = [];
  for (const i of path) {
    const f = formSetFiles.get(taskId + ':' + steps[i].id);
    if (f) files.push(f);
  }
  const text = formsetAnswersText(steps, answers, data && data.title, path);
  try {
    if (mode === 'save-only') {
      if (files.length) return 'blocked';
      if (!taskId) return 'failed'; // no draft key — 'saved' would claim an unrestorable record
      // The done draft IS the record — never persist a file answer without
      // its File (a name that claims an attachment which does not exist is
      // the phantom this mode exists to refuse). A staged file already
      // returned 'blocked' above; what remains is an unstaged name, e.g. an
      // off-path step a changed earlier answer pruned.
      const record = Object.assign({}, answers);
      for (const s of steps) {
        if (s.type === 'file' && !formSetFiles.has(taskId + ':' + s.id)) delete record[s.id];
      }
      return writeFormsetDraft(taskId, { answers: record, at: steps.length - 1, done: true, updatedAt: Date.now() })
        ? 'saved' : 'failed';
    }
    const args = { text, files, continuesTaskId: taskId };
    await createTask(args);
    return 'continued';
  } catch (e) {
    return 'failed';
  }
}

/**
 * The form-set renderer (P4, SPEC §4): one step per screen inside the answer
 * card — tap an option and it registers for ~200ms before the next step
 * slides in; text/file steps take an explicit Next; Back is always on screen.
 * Returns null when the payload cannot render (the caller falls back). The
 * whole interactive state lives in the draft + formSetFiles, so the turn
 * log's teardown/rebuild and even a reload restore the operator mid-flow —
 * the same hazard audioPlayerState exists for.
 */
function renderFormSet(data, task) {
  const steps = formsetSteps(data);
  if (!steps) return null;
  const taskId = task && typeof task.task_id === 'string' ? task.task_id : '';
  sweepFormsetDrafts();
  const mode = data && data.submit === 'update-conversation' ? 'update-conversation'
    : (data && data.submit === 'save-only' ? 'save-only' : 'create-task');
  const draft = taskId ? readFormsetDraft(taskId) : null;
  // Plain object is safe here: every key written into it is a step id, and
  // the normaliser's id-family regex already excludes prototype names — a
  // corrupt draft's foreign keys simply match no step.
  const answers = {};
  if (draft) {
    for (const [k, v] of Object.entries(draft.answers)) {
      if (typeof v === 'string' && v) answers[k] = v;
    }
  }
  // Draft first, preselected second — an answer the operator already gave
  // always beats the worker's default. And a preselected that names no option
  // (a payload past the validator) is a ghost answer the operator never made:
  // choice/confirm must match a label; text accepts any default; file steps
  // can never hold one (the file-drop below clears it anyway).
  for (const step of steps) {
    if (step.locked || !step.preselected || typeof answers[step.id] === 'string') continue;
    if ((step.type === 'choice' || step.type === 'confirm')
        && !step.options.some((o) => o.label === step.preselected)) continue;
    answers[step.id] = step.preselected;
  }
  // A restored file answer is a name without a file — drop it so the step
  // asks again (file objects are per-page, formSetFiles only).
  for (const step of steps) {
    if (step.type === 'file' && answers[step.id] && !formSetFiles.has(taskId + ':' + step.id)) {
      delete answers[step.id];
    }
  }

  // Mid-flow draft save — every answer-changing interaction re-persists the
  // in-flight draft (done:false) so a reload or a failed send restores the
  // operator where they left off. The save/submit done-writes mark done:true;
  // this one never does. taskId-guarded like every other draft write.
  function persist(atIndex) {
    if (!taskId) return;
    writeFormsetDraft(taskId, { answers, at: atIndex, done: false, updatedAt: Date.now() });
  }

  const root = h('div', { class: 'formset' });
  const stage = h('div', { class: 'formset-stage' });
  root.append(stage);

  // Attach control for images/documents - per form, not per step
  const attachSection = h('div', { class: 'formset-attach' });
  const fileInput = h('input', { type: 'file', hidden: true, 'aria-hidden': 'true' });
  const attachBtn = h('button', {
    class: 'act act-quiet', type: 'button',
    'aria-label': 'Attach an image or document',
    title: 'Attach file'
  }, h('span', { class: 'attach-icon' }, 'Attach'));
  const attachList = h('div', { class: 'formset-attach-list' });
  
  attachBtn.addEventListener('click', () => fileInput.value = '');
  fileInput.addEventListener('change', () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    // Store files per form (taskId)
    if (!formSetFiles.has(taskId)) formSetFiles.set(taskId, new Map());
    const formFiles = formSetFiles.get(taskId);
    // Use timestamp + filename as unique key
    const fileKey = Date.now() + '_' + f.name;
    formFiles.set(fileKey, f);
    attachList.append(createAttachItem(fileKey, f.name, () => {
      formFiles.delete(fileKey);
      if (!formFiles.size) attachList.replaceChildren();
      attachList.append(attachBtn);
    }));
    attachList.replaceChildren(...Array.from(formFiles.entries(), ([key, file]) => createAttachItem(key, file.name, () => {
      formFiles.delete(key);
      if (!formFiles.size) attachList.replaceChildren();
      attachList.append(attachBtn);
    })));
    fileInput.value = '';
    persist(atIndex);
  });
  
  function createAttachItem(key, fileName, onRemove) {
    const item = h('div', { class: 'formset-attach-item' });
    const nameEl = h('span', { class: 'formset-attach-name' }, fileName);
    const removeBtn = h('button', {
      class: 'act act-quiet', type: 'button',
      'aria-label': 'Remove ' + fileName,
      title: 'Remove',
      onclick: () => onRemove()
    }, '×');
    item.append(nameEl, removeBtn);
    return item;
  }

  const dropZone = h('div', { class: 'formset-attach-dropzone', 
    ondragover: (e) => { e.preventDefault(); e.currentTarget.classList.add('dragover'); },
    ondragleave: (e) => { e.preventDefault(); e.currentTarget.classList.remove('dragover'); },
    ondrop: (e) => {
      e.preventDefault();
      e.currentTarget.classList.remove('dragover');
      const files = e.dataTransfer.files;
      if (!files.length) return;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (!formSetFiles.has(taskId)) formSetFiles.set(taskId, new Map());
        const formFiles = formSetFiles.get(taskId);
        const fileKey = Date.now() + '_' + f.name;
        formFiles.set(fileKey, f);
        attachList.append(createAttachItem(fileKey, f.name, () => {
          formFiles.delete(fileKey);
          if (!formFiles.size) attachList.replaceChildren();
          attachList.append(attachBtn);
        }));
      }
      if (formSetFiles.has(taskId) && formSetFiles.get(taskId).size > 0) {
        attachList.replaceChildren(...Array.from(formSetFiles.get(taskId).entries(), ([key, file]) => createAttachItem(key, file.name, () => {
          formSetFiles.get(taskId).delete(key);
          if (!formSetFiles.get(taskId).size) attachList.replaceChildren();
          attachList.append(attachBtn);
        })));
      }
      persist(atIndex);
    }
  }, h('span', { class: 'attach-icon' }, '📎'), ' Drop files here');
  
  attachSection.append(attachBtn, fileInput, dropZone, attachList);
  root.append(attachSection);

  const isAnswered = (step) => step.locked ? Boolean(step.answer)
    : typeof answers[step.id] === 'string' && answers[step.id].length > 0;

  // The view pointer — a step INDEX, not a path index; the path itself is
  // derived on every render. Draft `at` wins; a stale or off-path `at` (the
  // answers it rode on were pruned) falls back to the furthest point.
  let atIndex = 0;
  {
    const path = formsetPath(steps, answers);
    const fromDraft = draft && Number.isInteger(draft.at) && draft.at >= 0
      && draft.at < steps.length && path.includes(draft.at);
    atIndex = fromDraft ? draft.at : path[path.length - 1];
  }

  let nextBtn = null;   // the text input's listener reaches it across renders
  let escapeInput = null;
  // A tap schedules its own advance ~200ms out; a second tap (or any manual
  // navigation) inside that window must cancel the first hop, not double it.
  // render() bumps navSeq — a timer that captured an older generation is
  // dead. The SECOND guard is cross-render: navSeq is per-closure, so a
  // rebuild's fresh renderer cannot see this copy's armed hop — the task
  // generation must also still be THIS render's, or the detached timer is
  // firing into a card the DOM already dropped.
  let navSeq = 0;
  const generation = (formSetGenerations.get(taskId) || 0) + 1;
  formSetGenerations.set(taskId, generation);

  /** Recompute the path and keep the view pointer on it — after an answer
   *  changes the walk may stop earlier, and a pointer off the path is a bug
   *  (the step it names may no longer be reachable). */
  const refreshPath = () => {
    const path = formsetPath(steps, answers);
    if (!path.includes(atIndex)) atIndex = path[path.length - 1];
    return path;
  };

  /** Move forward one derived hop — or submit when there is nowhere to go:
   *  the flow ended (next === -1) or the next step sits on the path AT OR
   *  BEHIND the view pointer (a backward branch is terminal — the operator
   *  already visited it; SPEC §4.3/risks: never allow cycles). A FORWARD hop
   *  to a visited step is plain navigation — that is exactly what changing a
   *  prior answer needs, or the flow could never move. */
  const advance = () => {
    const next = formsetNextIndex(steps, atIndex, answers);
    const path = formsetPath(steps, answers);
    if (next === -1 || next >= steps.length) { doSubmit(); return; }
    const atPos = path.indexOf(atIndex);
    const nextPos = path.indexOf(next);
    if (nextPos !== -1 && atPos !== -1 && nextPos <= atPos) { doSubmit(); return; }
    atIndex = next;
    render(1);
  };

  let submitting = false; // Submit and Submit early are two controls for one send
  const doSubmit = async (control) => {
    if (submitting) return;
    submitting = true;
    navSeq++;            // cancel any pending option-tap hop
    if (control) control.disabled = true; // advance() reaches us with none
    const result = await submitFormset(mode, steps, answers, data, taskId);
    if (result === 'sent' || result === 'continued' || result === 'saved') {
      for (const k of [...formSetFiles.keys()]) {
        if (k.startsWith(taskId + ':')) formSetFiles.delete(k);
      }
      if (taskId) writeFormsetDraft(taskId, { answers, at: atIndex, done: true, updatedAt: Date.now() });
      stage.replaceChildren(h('div', { class: 'formset-step' },
        h('div', { class: 'formset-done' },
          checkIcon(16, 'currentColor'),
          mode === 'save-only' ? ' Done — your answers are saved on this device.'
            : ' Done — your answers have been sent.')));
      if (result === 'continued') {
        refreshConversation().then(scrollFollowUpIntoView).catch(() => {});
      }
      showNotice(mode === 'save-only' ? 'Saved.' : 'Sent.');
      return;
    }
    submitting = false;
    if (control) control.disabled = false;
    showNotice(result === 'blocked'
      ? 'Files can’t be saved by this kind of form — remove the attachment to finish.'
      : (mode === 'save-only' ? 'Could not save that.' : 'Could not send — try again.'));
  };

  /**
   * Draw the current step. `dir` is the slide direction: +1 forward, -1 back.
   * One node per step — the transition is a CSS animation on a fresh node, so
   * every navigation animates (a real-DOM clone trick is unnecessary; a fresh
   * node IS the fresh animation).
   */
  const render = (dir) => {
    navSeq++;
    const path = refreshPath();
    const step = steps[atIndex];
    const node = h('div', { class: 'formset-step' + (dir < 0 ? ' back' : '') });
    node.append(h('div', { class: 'formset-progress' },
      'Step ' + (atIndex + 1) + ' of ' + steps.length));
    node.append(h('div', { class: 'formset-title' }, step.title));
    if (step.decide) node.append(h('div', { class: 'formset-decide' }, step.decide));

    escapeInput = null;
    if (step.locked) {
      node.append(h('div', { class: 'form-step-locked' },
        checkIcon(14, 'currentColor'), ' ', step.answer));
    } else if (step.type === 'text') {
      const input = h('input', {
        class: 'field', type: 'text',
        placeholder: 'Type your answer', 'aria-label': step.title,
      });
      if (typeof answers[step.id] === 'string') input.value = answers[step.id];
      input.addEventListener('input', () => {
        const value = input.value.trim();
        if (value) answers[step.id] = value; else delete answers[step.id];
        if (nextBtn) nextBtn.disabled = !value;
        persist(atIndex);
      });
      // Record button for text step - reuse existing voice capture
      const recordBtn = h('button', {
        class: 'act act-quiet', type: 'button',
        'aria-label': 'Record a voice note for ' + step.title,
        title: 'Record voice note',
        onclick: () => startTake()
      }, h('span', { class: 'micMark' }, micMark(20, 'currentColor', 0)));
      node.append(input, recordBtn);
    } else if (step.type === 'file') {
      const fileInput = h('input', { type: 'file', hidden: true, 'aria-hidden': 'true' });
      const pickBtn = h('button', {
        class: 'act act-quiet', type: 'button', 'aria-label': 'Choose a file for ' + step.title,
      }, answers[step.id] ? 'Change file' : 'Choose a file');
      const nameLine = h('div', { class: 'formset-file' }, answers[step.id] || 'No file chosen');
      fileInput.addEventListener('change', () => {
        const f = fileInput.files && fileInput.files[0];
        if (!f) return;
        formSetFiles.set(taskId + ':' + step.id, f);
        answers[step.id] = f.name;
        nameLine.replaceChildren(document.createTextNode(f.name));
        pickBtn.replaceChildren(document.createTextNode('Change file'));
        if (removeBtn) removeBtn.hidden = false;
        if (nextBtn) nextBtn.disabled = false;
        persist(atIndex);
      });
      pickBtn.addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });
      // Staged files must be removable — the save-only 'blocked' notice tells
      // the operator to remove the attachment, so the control has to exist
      // (and detaching a staged upload is honest UX in every mode).
      const removeBtn = h('button', {
        class: 'act act-quiet', type: 'button', hidden: !answers[step.id],
        'aria-label': 'Remove the attachment for ' + step.title,
      }, 'Remove');
      removeBtn.addEventListener('click', () => {
        formSetFiles.delete(taskId + ':' + step.id);
        delete answers[step.id];
        nameLine.replaceChildren(document.createTextNode('No file chosen'));
        pickBtn.replaceChildren(document.createTextNode('Choose a file'));
        removeBtn.hidden = true;
        if (nextBtn) nextBtn.disabled = true;
        persist(atIndex);
      });
      node.append(fileInput, pickBtn, removeBtn, nameLine);
    } else {
      // choice / confirm — one tap registers, then the slide. The escape
      // field is a choice step's only text lane (a confirm is a real Yes/No).
      const group = h('div', { class: 'form-options', role: 'radiogroup', 'aria-label': step.title });
      for (const opt of step.options) {
        const row = h('button', {
          class: 'option formset-option', type: 'button', role: 'radio',
          'aria-checked': answers[step.id] === opt.label ? 'true' : 'false',
        },
          h('span', { class: 'option-dot' },
            answers[step.id] === opt.label ? h('span', { class: 'option-dot-fill' }) : null),
          h('span', { class: 'form-option-text' },
            h('span', { class: 'form-option-label' }, opt.label),
            opt.note ? h('span', { class: 'form-option-note' }, opt.note) : null));
        row.addEventListener('click', () => {
          answers[step.id] = opt.label;
          if (escapeInput) escapeInput.value = '';
          persist(atIndex);
          render(1);
          const gen = navSeq;
          setTimeout(() => {
            if (gen === navSeq && formSetGenerations.get(taskId) === generation) advance();
          }, 200);
        });
        group.append(row);
      }
      node.append(group);
      if (step.type === 'choice') {
        escapeInput = h('input', {
          class: 'field form-escape', type: 'text',
          placeholder: 'Or type your own answer',
          'aria-label': step.title + ' — own answer',
        });
        if (answers[step.id] && !step.options.some((o) => o.label === answers[step.id])) {
          escapeInput.value = answers[step.id];
        }
        escapeInput.addEventListener('input', () => {
          const value = escapeInput.value.trim();
          if (value) {
            answers[step.id] = value;
            // a typed answer is the answer — the option rows uncheck
            for (const optRow of group.children) optRow.setAttribute('aria-checked', 'false');
          } else {
            delete answers[step.id];
          }
          if (nextBtn) nextBtn.disabled = !value;
          persist(atIndex);
        });
        node.append(escapeInput);
        // Type-or-record (operator 2026-11-27): the same record button the
        // wizard's steps carry — a finished recording replaces the picked
        // option as the answer; the step re-renders with the transcript.
        // Every answer-changing interaction re-persists the draft (convention
        // above) — the transcript call does it explicitly, not via the
        // re-render's trailing persist.
        const rec = stepRecorderControls('formset:' + taskId + ':' + step.id, 'Record voice answer',
          (transcript) => { answers[step.id] = transcript; persist(atIndex); },
          () => render(0));
        if (rec) node.append(rec.btn, rec.status);
      }
    }

    const controlsRow = h('div', { class: 'act-row' });
    const backBtn = h('button', {
      class: 'act act-quiet', type: 'button', disabled: path.indexOf(atIndex) <= 0,
      'aria-label': 'Back a step',
    }, 'Back');
    backBtn.addEventListener('click', () => {
      const pos = path.indexOf(atIndex);
      if (pos <= 0) return;
      atIndex = path[pos - 1];
      render(-1);
    });
    controlsRow.append(backBtn);

    const isLast = () => {
      const next = formsetNextIndex(steps, atIndex, answers);
      if (next === -1 || next >= steps.length) return true;
      const p = formsetPath(steps, answers);
      const nextPos = p.indexOf(next);
      return nextPos !== -1 && nextPos <= p.indexOf(atIndex);
    };
    const answered = isAnswered(step);
    if (isLast()) {
      nextBtn = h('button', {
        class: 'act act-primary', type: 'button', disabled: !answered,
        'aria-label': 'Submit answers',
      }, 'Submit');
      nextBtn.addEventListener('click', () => doSubmit(nextBtn));
      controlsRow.append(nextBtn);
    } else {
      nextBtn = h('button', {
        class: 'act act-primary', type: 'button', disabled: !answered,
        'aria-label': 'Next step',
      }, 'Next');
      nextBtn.addEventListener('click', advance);
      controlsRow.append(nextBtn);
      if (data && data.submit_early === true && path.some((i) => isAnswered(steps[i]))) {
        const earlyBtn = h('button', {
          class: 'act act-quiet', type: 'button', 'aria-label': 'Submit early',
        }, 'Submit early');
        earlyBtn.addEventListener('click', () => doSubmit(earlyBtn));
        controlsRow.append(earlyBtn);
      }
    }
    node.append(controlsRow);
    stage.replaceChildren(node);
    persist(atIndex);
  };

  if (draft && draft.done === true) {
    stage.replaceChildren(h('div', { class: 'formset-step' },
      h('div', { class: 'formset-done' },
        checkIcon(16, 'currentColor'),
        // 'sent' would lie about a save-only record — nothing left the device.
        mode === 'save-only' ? ' Done — your answers are saved on this device.'
          : ' Done — your answers have been sent.')));
    return root;
  }
  render(1);
  return root;
}

// ---------------------------------------------------------------------------
// Shared step recorder (type-or-record, operator 2026-11-27): the ONE record-
// and-transcribe implementation behind every answer surface's record button
// (wizard form steps, form-set steps, the single choice widget). The
// transcript rides the dictations pipeline — POST /api/v1/dictations, the pa
// transcription drain, poll GET /api/v1/dictations/:id — the ONE audio-to-
// text path this app has. (The form widget's inline recorder used to post to
// /tasks/<request_id>/transcribe, a route that has never existed server-side,
// so its recordings were dropped.) Browser globals are typeof-guarded so the
// source slices stay evaluable in the test sandboxes.
// ---------------------------------------------------------------------------
const STEP_REC_POLL_MS = 2000;      // transcript poll cadence
const STEP_REC_GIVE_UP_MS = 90000;  // no drain answer in 90s → honest failure
const stepRecActive = new Map();    // key -> { rec, chunks, stream, startedAt, done, resolveDone }
const stepRecSurface = new Map();   // key -> { btn, status }: the record control pair on the page NOW for that key

/** POST the take to the dictations pipeline and poll it to a transcript.
 *  Returns the trimmed text, or null when the drain failed or timed out —
 *  the audio itself stays under dictation/<id>/ on the server either way. */
async function stepRecorderTranscribe(blob, secs) {
  const fd = new FormData();
  fd.append('audio', blob, 'answer.webm');
  try {
    const res = await fetch(API + '/dictations?duration_ms=' + (secs * 1000), {
      method: 'POST', body: fd, headers: { 'Authorization': 'Bearer ' + getToken() },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const id = data && data.id;
    if (typeof id !== 'string') return null;
    const started = Date.now();
    while (Date.now() - started < STEP_REC_GIVE_UP_MS) {
      await new Promise((r) => setTimeout(r, STEP_REC_POLL_MS));
      let rec = null;
      try {
        const poll = await fetch(API + '/dictations/' + encodeURIComponent(id), {
          headers: { 'Authorization': 'Bearer ' + getToken() },
        });
        if (!poll.ok) return null;
        rec = await poll.json();
      } catch { return null; }
      if (rec && rec.state === 'done') {
        return typeof rec.text === 'string' && rec.text.trim() ? rec.text.trim() : null;
      }
      if (rec && rec.state === 'failed') return null;
    }
    return null;
  } catch { return null; }
}

/** The in-form / in-sheet voice recorder button (2026-11-30): the app's mic
 *  standard — `.mic-btn` ring + micMark glyph — in a compact 40px size. IDLE
 *  is the mic glyph; RECORDING is a filled accent ring with the stop square
 *  and a pulsing halo (styles.css `.mic-btn-rec`); BUSY (transcribing) is the
 *  same mic, disabled. No visible text: the aria-label / title carry the
 *  state ('Stop recording' while live). Class is set with setAttribute so any
 *  DOM shim (no classList) repaints it. */
function recordButtonPaint(btn, mode, idleTitle, extraCls) {
  const live = mode === 'recording';
  btn.setAttribute('class', 'mic-btn mic-btn-inline' + (live ? ' mic-btn-rec' : '')
    + (extraCls ? ' ' + extraCls : ''));
  btn.replaceChildren(live ? stopIcon(18, 'currentColor') : micMark(20, 'currentColor', 0));
  const label = live ? 'Stop recording' : idleTitle;
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.disabled = mode === 'busy';
}

/** 'Recording 0:07' — the elapsed-time status line of a live take. */
function recordElapsedText(startedAt) {
  const secs = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  return 'Recording ' + Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
}

/** Run `fn` every second; returns a stop function. unref()'d where the
 *  runtime has it (Node test sandboxes) so a forgotten ticker never holds a
 *  process open; the browser's numeric id has no unref and needs none. */
function recordTicker(fn) {
  const id = setInterval(fn, 1000);
  if (id && typeof id.unref === 'function') id.unref();
  return () => clearInterval(id);
}

/** Build this step's record control pair ({btn, status}), or null when
 *  recording is unavailable (no MediaRecorder / mic / another capture live).
 *  `key` namespaces the one live take per widget step; onTranscript(text)
 *  receives the finished transcript; onChanged() refreshes the surface after
 *  an answer lands or the control flips. */
function stepRecorderControls(key, title, onTranscript, onChanged) {
  const micOk = (typeof state === 'undefined' || !state.capture)
    && typeof MediaRecorder !== 'undefined'
    && typeof navigator !== 'undefined'
    && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  if (!micOk) return null;
  const status = h('span', { class: 'wizard-rec-status' });
  const refresh = typeof onChanged === 'function' ? onChanged : () => {};
  // A surface can rebuild its controls mid-take (a list refresh replaces the
  // card the control sits in). Every closure built for this key then paints
  // the pair that is on the page now, never the one it was built with — so a
  // take stopped on a rebuilt card says so at once instead of looking live.
  const surface = stepRecSurface.get(key) || { btn: null, status: null };
  stepRecSurface.set(key, surface);
  let busy = false; // a finished take is being turned into text
  let stopTick = null;
  const paint = () => {
    const live = stepRecActive.get(key);
    recordButtonPaint(surface.btn, live ? 'recording' : (busy ? 'busy' : 'idle'), title, 'wizard-rec');
    if (live) {
      surface.status.textContent = recordElapsedText(live.startedAt);
      if (!stopTick) {
        stopTick = recordTicker(() => {
          const cur = stepRecActive.get(key);
          if (cur !== live) { stopTick(); stopTick = null; return; }
          surface.status.textContent = recordElapsedText(cur.startedAt);
        });
      }
    } else {
      if (stopTick) { stopTick(); stopTick = null; }
      surface.status.textContent = surface.notice || '';
    }
  };
  const btn = h('button', {
    class: 'mic-btn mic-btn-inline wizard-rec', type: 'button',
    'aria-label': title, title,
    onclick: async () => {
      if (stepRecActive.has(key)) {
        const entry = stepRecActive.get(key);
        try { entry.rec.stop(); } catch { entry.resolveDone(); }
        await entry.done; // the stop handler owns transcript + refresh
        paint();
        return;
      }
      // The microphone takes a moment to open. A second tap in that moment
      // must not open a second recorder: the first would keep its stream.
      if (surface.opening) return;
      surface.opening = true;
      surface.cancelOpen = false;
      // The microphone this attempt opened: if the take cannot start, it must
      // not stay open in the background.
      let opened = null;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        opened = stream;
        // Cancelled (stepRecorderCancel) while the microphone was still opening: release it, record nothing.
        if (surface.cancelOpen) { stream.getTracks().forEach((t) => t.stop()); return; }
        const rec = new MediaRecorder(stream);
        const entry = { rec, chunks: [], stream, startedAt: Date.now(), resolveDone: null, done: null };
        entry.done = new Promise((resolve) => { entry.resolveDone = resolve; });
        rec.addEventListener('dataavailable', (ev) => {
          if (ev.data && ev.data.size) entry.chunks.push(ev.data);
        });
        rec.addEventListener('stop', async () => {
          stream.getTracks().forEach((t) => t.stop());
          stepRecActive.delete(key);
          if (entry.discard) entry.chunks.length = 0; // cancelled take (stepRecorderCancel): keep no audio, make no transcription call
          busy = entry.chunks.length > 0;
          surface.notice = null;
          paint(); // surface says idle while the text is on its way
          const secs = Math.max(1, Math.round((Date.now() - entry.startedAt) / 1000));
          let transcript = null;
          if (entry.chunks.length) {
            surface.status.textContent = 'Turning speech into text…';
            transcript = await stepRecorderTranscribe(
              new Blob(entry.chunks, { type: rec.mimeType || 'audio/webm' }), secs);
          }
          busy = false;
          recordButtonPaint(surface.btn, 'idle', title, 'wizard-rec');
          if (transcript) onTranscript(transcript);
          else if (entry.chunks.length) {
            // Kept on the surface: the stop's own repaint follows and would wipe a bare status line.
            surface.notice = 'Could not turn that into text — type it instead.';
            surface.status.textContent = surface.notice;
          }
          entry.resolveDone();
          refresh();
        });
        rec.start(1000);
        stepRecActive.set(key, entry);
        paint();
      } catch {
        if (opened) opened.getTracks().forEach((t) => t.stop());
        surface.status.textContent = 'Microphone unavailable.';
        refresh();
      } finally {
        surface.opening = false;
      }
    },
  }, micMark(20, 'currentColor', 0));
  surface.btn = btn;
  surface.status = status;
  if (stepRecActive.has(key)) paint();
  return { btn, status };
}

/** Stop the live take for `key` and throw it away: no transcription call, no transcript delivered. A no-op when none is live. */
function stepRecorderCancel(key) {
  const entry = stepRecActive.get(key);
  if (!entry) {
    // No take yet, but the microphone may still be opening (permission prompt): the attempt drops its stream when it lands.
    const surface = stepRecSurface.get(key);
    if (surface && surface.opening) surface.cancelOpen = true;
    return;
  }
  entry.discard = true;
  try { entry.rec.stop(); } catch { entry.resolveDone(); }
}

/**
 * P5: the three remaining pattern views — listing, guide, summary (SPEC
 * §5). Each `*Cards`/`*Steps`/`summarySections` function returns
 * { node, anchors } exactly like comparisonCards: `node` is the container
 * (null when nothing usable renders — the dispatchers then fall back), and
 * `anchors` carry { text, node } so chipRow() lands on the row/step/card it
 * names. Each `render*` function is the flat-path wrapper: the
 * recommendation leads (.cmp-lead, the same lead line the comparison view
 * draws) and the view follows. All three tolerate malformed payloads the way
 * comparison does — items that are not objects, or carry no usable name, are
 * skipped rather than thrown on (the validator's own rules plus the corrupt-
 * row rule renderStructuredFallback documents).
 *
 * Item detail resolution — one helper, three views. `item.summary` is the
 * one-line gloss (the listing's detail line, a section's lead sentence,
 * a step's subtitle); `item.description` is the fallback gloss; `attributes`
 * contribute a "Label: value; …" line when neither is present. `points` is a
 * bullet list and `done` the guide's initial checkmark — each consumed only
 * where the type's convention names it (validator help text is the
 * contract; unknown fields still pass).
 */

/** The item's prose lead: `summary`, else `description` ('' when neither —
 *  a name-only row is fine). Attributes are NOT folded in here: a view that
 *  also renders the attribute dl would print the same values twice. */
function itemLeadLine(item) {
  const sum = typeof item.summary === 'string' ? item.summary.trim() : '';
  if (sum) return sum;
  const desc = typeof item.description === 'string' ? item.description.trim() : '';
  return desc;
}

/** The item's display detail line: the prose lead, else the attribute pairs
 *  joined on one line ('' when none). For views that show no attribute list
 *  (listing rows, guide steps) this is the only place attributes surface.
 *  Attribute values are flattened to text — this line never renders markup,
 *  so no renderLines. */
function itemDetailLine(item) {
  const lead = itemLeadLine(item);
  if (lead) return lead;
  const attrs = item.attributes && typeof item.attributes === 'object' && !Array.isArray(item.attributes)
    ? item.attributes : null;
  if (!attrs) return '';
  const parts = [];
  for (const key of Object.keys(attrs)) {
    // Object.keys yields own enumerable names only, so hasOwnProperty is not
    // needed here — unlike comparisonCards' cross-item key union, these keys
    // come from THIS item.
    const value = attrs[key];
    parts.push(key + ': ' + (value === null || value === undefined ? '' : String(value)));
  }
  return parts.join('; ');
}

/** The item's bullet list: `points` filtered to non-empty strings. */
function itemPoints(item) {
  return Array.isArray(item.points)
    ? item.points.filter((p) => typeof p === 'string' && p.trim())
    : [];
}

/**
 * The listing view: one compact row per item — the name, one detail line,
 * and the action row. A listing is a directory (providers, branches,
 * candidates), not a comparison: rows read top-to-bottom and get their own
 * .lst- classes — P6's device layout classes stay comparison-only, and a
 * listing row is never a swipe card.
 */
function listingCards(data, task) {
  const items = Array.isArray(data.items) ? data.items : [];
  const rows = [];
  const anchors = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    const children = [h('p', { class: 'lst-name' }, h('strong', null, name))];
    const detail = itemDetailLine(item);
    if (detail) children.push(h('p', { class: 'lst-detail' }, detail));
    const actions = renderActionButtons(item.actions, task, name);
    if (actions.length) children.push(h('div', { class: 'cmp-actions' }, ...actions));
    const row = h('div', { class: 'lst-item' }, ...children);
    rows.push(row);
    anchors.push({ text: name, node: row });
  }
  if (!rows.length) return { node: null, anchors: [] };
  return { node: h('div', { class: 'lst-list' }, ...rows), anchors };
}

/** P5 flat path: the listing view under its lead line. */
function renderListing(data, task) {
  const nodes = [];
  const lead = structuredLeadText(data);
  if (lead) nodes.push(h('p', { class: 'cmp-lead' }, lead));
  const view = listingCards(data, task);
  if (view.node) nodes.push(view.node);
  return nodes;
}

/**
 * The guide view: a numbered, checkable step list — the answer is a
 * procedure, and the check state is the operator's progress, so it persists
 * at `vi.guide.done` through the same name-store the save action uses
 * (`toggleNameInStore`, seeded by the worker's own `done: true` marks — a
 * guide that arrives half-finished paints that progress, and the operator's
 * later marks are then authoritative). The head reads "N of M done" and the
 * bar repaints on every toggle: a tap that leaves no visible trace is a tap
 * that did nothing (SPEC §3.2's rule, kept).
 */
function guideSteps(data, task) {
  const items = Array.isArray(data.items) ? data.items : [];
  const taskId = task && typeof task.task_id === 'string' ? task.task_id : '';
  const seed = items
    .filter((item) => item && typeof item === 'object' && item.done === true
      && typeof item.name === 'string' && item.name.trim())
    .map((item) => item.name.trim());
  const names = [];
  const steps = [];
  const stepViews = [];
  const anchors = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    names.push(name);
    const n = names.length;
    const check = h('button', {
      class: 'gde-check', type: 'button', role: 'checkbox',
      'aria-checked': 'false',
      'aria-label': 'Done: ' + name,
    }, checkIcon(16, 'currentColor'), h('span', { class: 'gde-num' }, String(n)));
    const children = [check, h('p', { class: 'gde-name' }, h('strong', null, name))];
    const detail = itemDetailLine(item);
    if (detail) children.push(h('p', { class: 'gde-detail' }, detail));
    const points = itemPoints(item);
    if (points.length) {
      children.push(h('ul', { class: 'gde-points' },
        ...points.map((p) => h('li', null, ...renderLines(p)))));
    }
    const actions = renderActionButtons(item.actions, task, name);
    if (actions.length) children.push(h('div', { class: 'cmp-actions' }, ...actions));
    const step = h('div', { class: 'gde-step' }, ...children);
    check.addEventListener('click', () => {
      const state = toggleNameInStore(LS_GUIDE_DONE, task, name, seed);
      if (state === null) { showNotice('Could not mark that.'); return; }
      // Repaint from the store, not from `state` alone: marks key by NAME,
      // so a repeated step name flips every step carrying it — repainting
      // only the tapped node would leave its twin stale and the head count
      // short.
      paintGuideState();
    });
    steps.push(step);
    stepViews.push({ check, step, name });
    anchors.push({ text: name, node: step });
  }
  if (!steps.length) return { node: null, anchors: [] };
  const head = h('p', { class: 'gde-head' });
  const bar = h('progress', { class: 'gde-bar', max: String(steps.length) });
  function readMarks() {
    // nameStoreList yields [] for a missing key too, so presence is decided
    // by hasOwnProperty — without it a task with no stored list reads as []
    // and swallows the worker's done marks (an empty array is truthy).
    const store = taskId ? nameStore(LS_GUIDE_DONE) : null;
    const list = store && Object.prototype.hasOwnProperty.call(store, taskId)
      ? nameStoreList(store, taskId) : null;
    return list || seed;
  }
  // One paint pass for render AND toggle: every step's check state comes
  // from the live marks (initial paint = the seed-or-store snapshot), and
  // the head counts PAINTED steps — a name carried by two steps counts
  // twice, matching the two checks it visibly sets.
  function paintGuideState() {
    const marked = readMarks();
    let doneCount = 0;
    for (const v of stepViews) {
      const on = marked.includes(v.name);
      if (on) doneCount++;
      v.check.setAttribute('aria-checked', on ? 'true' : 'false');
      v.step.setAttribute('class', on ? 'gde-step done' : 'gde-step');
    }
    head.replaceChildren(doneCount + ' of ' + names.length + ' done');
    bar.setAttribute('value', String(doneCount));
  }
  paintGuideState();
  return { node: h('div', { class: 'gde-list' }, head, bar, ...steps), anchors };
}

/** P5 flat path: the guide view under its lead line. */
function renderGuide(data, task) {
  const nodes = [];
  const lead = structuredLeadText(data);
  if (lead) nodes.push(h('p', { class: 'cmp-lead' }, lead));
  const view = guideSteps(data, task);
  if (view.node) nodes.push(view.node);
  return nodes;
}

/**
 * The summary view: one section card per item — a `points` bullet list when
 * the worker structured it, the attribute definition list otherwise (the
 * same .cmp-attrs dl the comparison cards draw), the detail line as the
 * section's lead sentence when both exist. A summary is prose broken into
 * titled blocks; it is never a swipe row.
 */
function summarySections(data, task) {
  const items = Array.isArray(data.items) ? data.items : [];
  const cards = [];
  const anchors = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    const children = [h('p', { class: 'sum-name' }, h('strong', null, name))];
    // The prose lead only — attributes render below as the dl; folding them
    // into this line too would print the same values twice on one card.
    const detail = itemLeadLine(item);
    if (detail) children.push(h('p', { class: 'sum-detail' }, detail));
    const points = itemPoints(item);
    if (points.length) {
      children.push(h('ul', { class: 'sum-points' },
        ...points.map((p) => h('li', null, ...renderLines(p)))));
    } else {
      const attrs = item.attributes && typeof item.attributes === 'object'
        && !Array.isArray(item.attributes) ? item.attributes : null;
      if (attrs) {
        const dl = h('dl', { class: 'cmp-attrs' });
        let rows = 0;
        for (const key of Object.keys(attrs)) {
          // Own keys only (Object.keys) — the cross-item hasOwnProperty guard
          // comparisonCards needs does not apply inside one item's own map.
          dl.append(h('dt', null, key), h('dd', null, ...renderLines(String(attrs[key]))));
          rows++;
        }
        if (rows) children.push(dl);
      }
    }
    const actions = renderActionButtons(item.actions, task, name);
    if (actions.length) children.push(h('div', { class: 'cmp-actions' }, ...actions));
    const card = h('div', { class: 'sum-card' }, ...children);
    cards.push(card);
    anchors.push({ text: name, node: card });
  }
  if (!cards.length) return { node: null, anchors: [] };
  return { node: h('div', { class: 'sum-cards' }, ...cards), anchors };
}

/** P5 flat path: the summary view under its lead line. */
function renderSummary(data, task) {
  const nodes = [];
  const lead = structuredLeadText(data);
  if (lead) nodes.push(h('p', { class: 'cmp-lead' }, lead));
  const view = summarySections(data, task);
  if (view.node) nodes.push(view.node);
  return nodes;
}

/**
 * P6: the layout class a task's `surface` hint contributes to the comparison
 * container. `surface` (schema v13) is the viewport class of the device the
 * QUESTION was asked from, captured once at creation — never the viewport the
 * answer is being read on. It chooses which layout the container STARTS in and
 * nothing else: it never gates content (SPEC §6.3), and the 680px media query
 * takes a desktop grid away again on a narrow screen (styles.css § device
 * surface).
 *
 * Anything other than 'phone' or 'desktop' contributes NO class — including
 * the NULL every pre-v13 row carries, an absent field from an older shell, and
 * a garbage value that somehow got past the server allowlist. No class is the
 * exact pre-P6 rendering, so the fail-open path and the historical path are
 * the same path, and neither is a special case.
 *
 * Comparison only (P5 reserved the `.cmp-` prefix for exactly this). Listing
 * rows, guide steps and summary cards are unaffected this phase — their phone
 * and desktop forms differ by column count, not by layout model, and stay
 * CSS-only.
 */
function surfaceLayoutClass(task) {
  const surface = task && typeof task.surface === 'string' ? task.surface : '';
  if (surface === 'phone') return 'cmp-phone';
  if (surface === 'desktop') return 'cmp-desktop';
  return '';
}

/**
 * The comparison view's cards — ONE DOM for every layout. The CSS media query
 * in styles.css turns the desktop grid into a swipe row under 680px; nothing
 * here branches on the viewport. `cmp-swipe` is a COUNT modifier only (SPEC
 * Risks: two cards read better stacked than as a snap row), and it changes no
 * markup and no desktop layout. `cmp-phone`/`cmp-desktop` (P6) are the
 * ASKING-DEVICE modifier — appended, never substituted, so a task with no
 * surface hint produces the identical class string it produced before P6.
 *
 * Returns { node, anchors }: `node` is the container (null when there is
 * nothing to show, which is what lets the caller fall through to markdown), and
 * `anchors` are what chipRow() jumps to — a chip lands on the item it names.
 */
function comparisonCards(data, task) {
  const items = Array.isArray(data.items) ? data.items : [];
  const keys = comparisonAttributeKeys(items);
  const cards = [];
  const anchors = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    const children = [h('p', { class: 'cmp-name' }, h('strong', null, name))];
    const attrs = item.attributes && typeof item.attributes === 'object' && !Array.isArray(item.attributes)
      ? item.attributes : null;
    if (attrs && keys.length) {
      const dl = h('dl', { class: 'cmp-attrs' });
      for (const key of keys) {
        // hasOwnProperty, not `in`: a sibling card declaring a prototype-named
        // key ('toString') must not leak Object.prototype's function source
        // into THIS card as an attribute value.
        if (!Object.prototype.hasOwnProperty.call(attrs, key)) continue;
        dl.append(h('dt', null, key), h('dd', null, ...renderLines(String(attrs[key]))));
      }
      children.push(dl);
    }
    const actions = renderActionButtons(item.actions, task, name);
    if (actions.length) children.push(h('div', { class: 'cmp-actions' }, ...actions));
    const card = h('div', { class: 'cmp-card' }, ...children);
    cards.push(card);
    anchors.push({ text: name, node: card });
  }
  if (!cards.length) return { node: null, anchors: [] };
  const device = surfaceLayoutClass(task);
  const node = h('div', {
    class: (cards.length >= 3 ? 'cmp-cards cmp-swipe' : 'cmp-cards') + (device ? ' ' + device : ''),
  }, ...cards);
  return { node, anchors };
}

/**
 * P2: the comparison renderer (SPEC §2), flat path — the recommendation leads
 * and the cards follow. The tiered path uses comparisonCards() directly: there
 * the recommendation is already the IN SHORT lead above the disclosure, and
 * repeating it inside the disclosure reads as a bug. `data.title` is not
 * rendered either — the conversation header already carries the title, and the
 * IN SHORT card leads when the answer is tiered.
 */
function renderComparison(data, task) {
  const nodes = [];
  const lead = structuredLeadText(data);
  if (lead) nodes.push(h('p', { class: 'cmp-lead' }, lead));
  const cards = comparisonCards(data, task);
  if (cards.node) nodes.push(cards.node);
  return nodes;
}

/**
 * The detail region for a structured answer. Comparison gets its cards;
 * form-set gets its interactive flow (P4) — or the P1 fallback's readable
 * step list when the payload cannot safely render (a malformed decision tree
 * is a list, never a blank disclosure and never a half-built tree). The
 * three pattern types (P5) get their dedicated views; an empty pattern view
 * is meaningful, not an error — the caller falls through to the markdown
 * path rather than rendering a blank answer (SPEC Risks: "a bad structured
 * payload doesn't break the answer, it falls through"). Unknown types keep
 * the P1 fallback.
 */
function structuredDetail(data, task) {
  if (data.type === 'comparison') {
    const cards = comparisonCards(data, task);
    return { nodes: cards.node ? [cards.node] : [], anchors: cards.anchors };
  }
  if (data.type === 'form-set') {
    const node = renderFormSet(data, task);
    return { nodes: node ? [node] : renderStructuredFallback(data), anchors: [] };
  }
  if (data.type === 'listing' || data.type === 'guide' || data.type === 'summary') {
    const view = data.type === 'listing' ? listingCards(data, task)
      : data.type === 'guide' ? guideSteps(data, task)
      : summarySections(data, task);
    return { nodes: view.node ? [view.node] : [], anchors: view.anchors };
  }
  return { nodes: renderStructuredFallback(data), anchors: [] };
}

/**
 * Dispatch structured data to the renderer for its type. `comparison`,
 * `form-set`, `listing`, `guide` and `summary` have dedicated renderers
 * (P2, P4, P5); every other type keeps the P1 fallback. A form-set whose
 * steps cannot normalise falls back to the readable step list, not to
 * nothing; a pattern view with nothing usable falls through to the
 * markdown path via an empty node list.
 */
function renderStructuredAnswer(data, task) {
  switch (data.type) {
    case 'comparison': return renderComparison(data, task);
    case 'listing': return renderListing(data, task);
    case 'guide': return renderGuide(data, task);
    case 'summary': return renderSummary(data, task);
    case 'form-set': {
      const node = renderFormSet(data, task);
      return node ? [node] : renderStructuredFallback(data);
    }
    default: return renderStructuredFallback(data);
  }
}

/** The tier shape for a task with no summary text at all (a structured-only
 *  answer): never tiered, so the flat renderer draws it. */
const EMPTY_TIER = { tiered: false, lead: '', words: 0 };

/**
 * P2: the answer region's nodes for one task — the single place the structured
 * and markdown paths meet. Structured data wins when it renders something;
 * absent, unparseable, or EMPTY structured data falls through to the markdown
 * path exactly as before. The tier gate is the markdown path's own gate
 * (answerTier over the STRIPPED summary — leading producer `[pa assert]` lines
 * never reach the rendered full answer, the tier count or the fallback lead),
 * so a short structured answer still shows its cards immediately instead of
 * hiding them behind a disclosure. Storage/copy stay raw.
 */
function answerRegionParts(task) {
  const summary = stripProducerLogLines(task.result_summary);
  const tier = summary.trim() ? answerTier(summary) : EMPTY_TIER;
  const structured = task.result_structured ? safeParseStructured(task.result_structured) : null;
  let parts = [];
  if (structured) {
    parts = tier.tiered
      ? tieredStructuredNodes(task, structured, tier)
      : renderStructuredAnswer(structured, task);
    if (parts && parts.length) {
      // Append synthetic photo blocks for markerless result-* images
      const photoNames = resultPhotoNames(task);
      if (photoNames.length) {
        const photoNodes = [];
        for (const name of photoNames) {
          renderAttachImageBlock({ name }, photoNodes, 0, task.task_id);
        }
        parts = [...parts, ...photoNodes];
      }
      return parts;
    }
  }
  if (!summary.trim()) return [];
  parts = tier.tiered ? tieredAnswerNodes(task, tier, summary) : renderAnswerNodes(summary, task.task_id);
  // Append synthetic photo blocks for markerless result-* images (flat path too)
  const photoNames = resultPhotoNames(task);
  if (photoNames.length) {
    const photoNodes = [];
    for (const name of photoNames) {
      renderAttachImageBlock({ name }, photoNodes, 0, task.task_id);
    }
    parts = [...parts, ...photoNodes];
  }
  return parts;
}

/**
 * The ONE default-visible routing surface (router-metadata wave, decision 33,
 * 2026-09-20): a placement CHANGE (diverted / new-conversation / split) says
 * so on the answer card in one plain sentence — never routing jargon. On a
 * diverted turn whose target is a ledger conversation id (vi-<12 hex>) the
 * phrase "another conversation" is a real link that opens the origin
 * conversation; any other target shape renders the same honest text with no
 * link. `continued-here` and NULL render NOTHING — the default view carries
 * no routing words at all.
 */
/** Return unreferenced result-*.jpg attachment names for a task.
 *  Excludes names matched by :::img markers in result_summary. */
function resultPhotoNames(task) {
  const summary = task.result_summary || '';
  const markerNames = new Set();
  for (const line of summary.split('\n')) {
    const m = /^:::img\s+(\S+)/.exec(line);
    if (m) markerNames.add(m[1]);
  }
  const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'];
  return (task.attachments || [])
    .filter(a => {
      const ext = attachmentExtension(a.name).toLowerCase();
      return IMAGE_EXTENSIONS.includes(ext) && /^result-/.test(a.name);
    })
    .map(a => a.name)
    .filter(name => !markerNames.has(name));
}
function answerRoutingLine(task) {
  const placement = task.router_placement;
  if (placement === 'new-conversation') {
    return h('p', { class: 'answer-routing' }, 'This work started a new conversation');
  }
  if (placement === 'split') {
    return h('p', { class: 'answer-routing' }, 'Split across conversations');
  }
  if (placement === 'diverted') {
    const target = task.router_target;
    if (typeof target === 'string' && /^vi-[0-9a-f]{12}$/.test(target)) {
      return h('p', { class: 'answer-routing' }, 'Moved here from ',
        h('a', {
          href: '#',
          onclick: (e) => {
            if (e && e.preventDefault) e.preventDefault();
            navigate('conversation', target);
          },
        }, 'another conversation'));
    }
    return h('p', { class: 'answer-routing' }, 'Moved here from another conversation');
  }
  return null;
}

/**
 * Answer provenance (WS3, 2026-09-18): a quiet chip + expandable details on
 * answered cards. Fail-open — pre-v15 rows (every worker field NULL) get no
 * chip at all and render byte-identically to before. The chip is deliberately
 * NOT the accent tone: gold means "ready"; this is secondary metadata. The
 * detail lines are plain language only. Deviation noted for the operator:
 * the record's own id is rendered as the task reference — the label
 * "Reference" with `task.task_id` as the value — because the operator reads
 * that id back to us in feedback; nothing else identifies the record in
 * plain language.
 *
 * Decision 33 (2026-09-20, router-metadata wave): the collapsed label is the
 * plain inspect phrase — never the raw model/CLI name, which is technical
 * noise on the default view. Model, effort, worker, and the v16 router_*
 * routing rows live ONLY in the expanded details; each routing row renders
 * only when its field is non-NULL, `continued-here` adds no row, and the
 * `Decided by` row exists only for the operator-steer case (a router-decided
 * turn's `Chosen by` row already names the decider).
 */
function answerProvenanceRow(task) {
  // With no model and no CLI nothing was instrumented — there is nothing to
  // inspect and no chip (the WS3 fail-open rule, unchanged). A skill
  // deliverable is the one exception: a cmd-workered skill leaves worker_*
  // all NULL yet still has honest provenance — its own name.
  if (!task.worker_model && !task.worker_cli && task.source !== 'skill') return null;
  const chipLabel = 'How this was answered';
  const rows = [];
  const split = splitModelEffort(task.worker_cli, task.worker_model, task.worker_effort);
  // Helper, model and effort are SEPARATE labelled rows (2026-11-09 operator
  // feedback): the helper comes first, and the raw cli token is never shown.
  if (task.worker_cli) rows.push(['Helper', plainWorkerLabel(task.worker_cli)]);
  // Model row uses modelDisplay for readable name + maker + variant
  const disp = modelDisplay(task.worker_cli, split.model);
  if (disp.name) {
    const variantParts = [];
    if (split.variant) variantParts.push(split.variant);
    if (disp.variant) variantParts.push(disp.variant);
    const variantStr = variantParts.length ? ' (' + variantParts.join(', ') + ')' : '';
    const modelVal = disp.maker ? disp.maker + ' · ' + disp.name + variantStr : disp.name + variantStr;
    rows.push(['Model', modelVal]);
  }
  if (split.effort) rows.push(['Effort', split.effort]);
  if (task.source === 'voice') rows.push(['How it was asked', 'spoken']);
  else if (task.source === 'text') rows.push(['How it was asked', 'typed']);
  else if (task.source === 'skill') rows.push(['Delivered by', 'the ' + (task.skill || 'unnamed') + ' skill']);
  if (task.task_id) rows.push(['Reference', task.task_id]);
  // Routing rows (v16): expanded view only (decision 33), plain register.
  // "Chosen by" names the routing decision in the operator's own terms (S18).
  // 'ladder' is read-only legacy — kept so a row stamped before the routing
  // brain still reads; it is never produced again.
  const CHOSEN_BY_TEXT = {
    router: 'automatic routing',
    ladder: 'standard selection',
    command: 'your instruction',
    floor: 'standard selection',
    rule: 'a fixed rule',
    rung2: 'backup routing',
    origin: 'the conversation it belongs to',
  };
  // Own-key lookup, not a bare index: task_telemetry.py stores
  // PA_ROUTING_DECISION verbatim (no vocabulary check) and the column is bare
  // TEXT, so an inherited key like 'toString'/'__proto__' would otherwise be a
  // truthy hit and print its own source text into the card.
  const decision = task.router_decision;
  const chosenBy = decision && Object.prototype.hasOwnProperty.call(CHOSEN_BY_TEXT, decision)
    ? CHOSEN_BY_TEXT[decision] : '';
  if (chosenBy) rows.push(['Chosen by', chosenBy]);
  if (task.router_steer === 'steer') rows.push(['Correction', 'sent to the task already running']);
  else if (task.router_steer === 'wait') rows.push(['Timing', 'waited for the running task to finish']);
  if (task.router_steer_by === 'operator' && task.router_steer) rows.push(['Decided by', 'you did']);
  // Operator model select (2026-11-13; prompt-model-steering WP3, 2026-12-06
  // SPEC §2.5): the operator's pick vs what actually served, expanded details
  // only, in the pick vocabulary's three words — 'operator' (honored),
  // 'overridden', and the new 'unavailable' (a parseable pick existed on the
  // governing task but did not resolve — bans, benches, prefs-disabled,
  // catalog-less model picks). Own-key lookups (both columns are bare TEXT
  // stored verbatim, so an inherited key must not hit). <X> reads the task's
  // frozen snapshot — the model label through modelDisplay, else the helper;
  // operator/overridden fail open to the serving model name for an unreadable
  // snapshot; 'unavailable' needs the pick's own name to say why-not, so an
  // unreadable snapshot there renders no row at all (fail-open silent).
  const opSel = Object.prototype.hasOwnProperty.call(task, 'router_operator_select')
    ? task.router_operator_select : null;
  if (opSel === 'operator' || opSel === 'overridden' || opSel === 'unavailable') {
    let pick = null;
    try {
      pick = typeof task.manual_select === 'string' ? JSON.parse(task.manual_select) : null;
    } catch { pick = null; }
    const servingSplit = splitModelEffort(task.worker_cli, task.worker_model);
    const servingDisp = modelDisplay(task.worker_cli, servingSplit.model);
    const serving = servingDisp.name
      ? (servingDisp.maker ? servingDisp.maker + ' · ' + servingDisp.name : servingDisp.name)
      : plainWorkerLabel(task.worker_cli);
    let pickLabel = serving;
    if (pick && pick.cli) {
      if (pick.model) {
        const pickDisp = modelDisplay(pick.cli, splitModelEffort(pick.cli, pick.model).model);
        pickLabel = pickDisp.name || pick.model;
      } else {
        pickLabel = plainWorkerLabel(pick.cli);
      }
    }
    let pickText = null;
    if (opSel === 'operator') {
      pickText = 'Served on ' + serving + ', as you picked.';
    } else if (opSel === 'overridden') {
      pickText = 'You picked ' + pickLabel + '; this turn served on ' + serving + '.';
    } else if (pick && pick.cli) {
      pickText = 'You picked ' + pickLabel + ', but it is not available right now.';
    }
    if (pickText) {
      // The bare-pick model-source word (SPEC §2.6): rides ONLY bare picks —
      // a pick that names a model is its own source. Appended to the pick row;
      // an absent or foreign word adds nothing.
      const srcWord = Object.prototype.hasOwnProperty.call(task, 'router_model_source')
        ? task.router_model_source : null;
      if (srcWord === 'prefs-row') {
        pickText += ' Model from your saved setting.';
      } else if (srcWord === 'worker-default' && servingSplit.model) {
        const servedName = modelDisplay(task.worker_cli, servingSplit.model).name || servingSplit.model;
        pickText += ' Model: ' + servedName + ' (its default).';
      }
      rows.push(['Your pick', pickText]);
    }
  }
  // routing-brain-owns-dispatch (2026-10-19): how the resume/fresh decision
  // was made — expanded details only, plain register, own-key lookup (the
  // column is bare TEXT stored verbatim, so an inherited key must not hit).
  const RESUME_TEXT = {
    'router-resume': 'Continued the earlier conversation',
    'router-fresh': 'Started fresh — the earlier thread looked unhealthy',
    'floor-resume': 'Continued the earlier conversation (default)',
    'floor-fresh': 'Started fresh (default)',
    'premise-failed': 'Started fresh — the earlier session was no longer available',
  };
  const resumeWord = task.router_resume;
  const resumeText = resumeWord && Object.prototype.hasOwnProperty.call(RESUME_TEXT, resumeWord)
    ? RESUME_TEXT[resumeWord] : '';
  if (resumeText) rows.push(['Continuity', resumeText]);
  if (task.router_effort_proj === 'nearest') rows.push(['Effort note', 'adjusted to the closest setting']);
  else if (task.router_effort_proj === 'recategorize') rows.push(['Effort note', 'this assistant has no effort control']);
  if (typeof task.router_failovers === 'number' && task.router_failovers >= 1) {
    rows.push(['Attempts', 'tried ' + task.router_failovers + ' other assistant' + (task.router_failovers > 1 ? 's' : '') + ' first']);
  }
  // U19 (phase B): a close placement call is a label, not an escalation - it
  // says so in the expanded details only, never on the collapsed chip.
  if (task.router_confidence === 'low') rows.push(['Confidence', 'low — a best guess']);
  // Router-decline logging (2026-10-16): when the automatic routing produced
  // no judgment and the task went to its default place anyway, the expanded
  // details say WHY. Plain register, own-key lookup (task_telemetry/route_task
  // store the word verbatim in bare TEXT), expanded view only.
  const DECLINE_TEXT = {
    timeout: 'went to the default place — the router was too slow to answer',
    'schema-reject': 'went to the default place — the router gave an answer it could not use',
    'below-confidence': 'went to the default place — not enough certainty where it belongs',
    unavailable: 'went to the default place — the router was unavailable',
  };
  const decline = task.router_decline;
  const declineText = decline && Object.prototype.hasOwnProperty.call(DECLINE_TEXT, decline)
    ? DECLINE_TEXT[decline] : '';
  if (declineText) rows.push(['Placement', declineText]);
  const detailsId = 'answer-provenance-' + task.task_id;
  const details = h('div', { class: 'answer-provenance-details', id: detailsId, hidden: true },
    ...rows.map(([labelText, value]) =>
      h('p', null, h('span', { class: 'ap-label' }, labelText + ': '), h('strong', null, value))));
  const chip = h('button', {
    class: 'answer-provenance-chip', type: 'button',
    'aria-expanded': 'false', 'aria-controls': detailsId,
    onclick: () => {
      const open = chip.getAttribute('aria-expanded') === 'true';
      chip.setAttribute('aria-expanded', String(!open));
      details.hidden = open;
    },
    onkeydown: (e) => {
      if (e && e.key === 'Escape') {
        chip.setAttribute('aria-expanded', 'false');
        details.hidden = true;
      }
    },
  }, strokeIcon(13, 'currentColor', [
    'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
    'M12 16v-4', 'M12 8h.01',
  ]), chipLabel);
  return h('div', { class: 'answer-provenance' }, chip, details);
}

/**
 * Batched agent provenance (WP-T4, 2026-09-22 provenance-telemetry wave) —
 * the same honesty rule as answerProvenanceRow, at two coarser levels.
 * workProvenanceText names one task's worker inside its EXPANDED work-log as
 * compact format — `<Label> · <model>[ (<variant>)] · <effort> effort`
 * (2026-11-09 operator feedback: no "Helper:", "Model:", "Effort:" labels);
 * conversationProvenanceBlock batches every task in a
 * conversation into a 'Who worked on this' chip inside the summary. Nothing
 * is ever named that was not recorded: a task or conversation with all-NULL
 * worker fields renders exactly what it rendered before this wave.
 */
function workProvenanceText(task) {
  if (!task) return null;
  const cli = (task.worker_cli || '').trim();
  const model = (task.worker_model || '').trim();
  const effort = (task.worker_effort || '').trim();
  // Plain helper label + the recorded model (+ effort) — effort parsed for
  // ANY cli when the model id carries an effort suffix (2026-11-09).
  if (cli || model) {
    const split = splitModelEffort(cli, model, effort);
    // If splitter didn't extract effort (model has no suffix), fall back to provided effort.
    const displayEffort = split.effort || effort;
    const label = plainWorkerLabel(cli);
    // Use modelDisplay for readable name + maker + variant
    const disp = modelDisplay(cli, split.model);
    let s = label;
    if (disp.name) {
      const variantParts = [];
      if (split.variant) variantParts.push(split.variant);
      if (disp.variant) variantParts.push(disp.variant);
      const variantStr = variantParts.length ? ' (' + variantParts.join(', ') + ')' : '';
      if (disp.maker) s += ' · ' + disp.maker + ' · ' + disp.name + variantStr;
      else s += ' · ' + disp.name + variantStr;
    }
    if (displayEffort) s += ' · ' + displayEffort + ' effort';
    return s;
  }
  if (task.source === 'skill' && task.skill) return 'the ' + task.skill + ' skill';
  return null;
}

/**
 * Groups one conversation's tasks by unique (cli, model, effort) worker
 * combination — skill deliverables with no worker fields group by skill name —
 * in first-appearance order. Each group carries its bare description, task
 * count, and whether any member is still working (non-terminal state).
 * 'unrecorded' sorts last and survives only alongside at least one real
 * combination; a conversation with no recorded provenance returns [].
 */
function conversationProvenanceGroups(tasks) {
  const order = [];
  const groups = new Map();
  for (const task of tasks || []) {
    if (!task) continue;
    // Failover attribution (2026-10-30, operator Q2): a CLOSED hop that did
    // work also worked on this message; a hop that died at spawn did not.
    // Failed hops never mark the group "working now".
    const hops = taskWorkerHops(task);
    const rowKey = 'w|' + (task.worker_cli || '').trim() + '|' + (task.worker_model || '').trim() + '|' + (task.worker_effort || '').trim();
    const seenHop = new Set();
    for (let i = 0; i < hops.length - 1; i++) {
      const hop = hops[i];
      if (!hop.didWork) continue;
      const hopKey = 'w|' + hop.w.cli + '|' + hop.model + '|' + hop.effort;
      if (hopKey === rowKey || seenHop.has(hopKey)) continue;
      seenHop.add(hopKey);
      let hg = groups.get(hopKey);
      if (!hg) {
        hg = { desc: workProvenanceText({ worker_cli: hop.w.cli, worker_model: hop.model, worker_effort: hop.effort }), count: 0, working: false };
        groups.set(hopKey, hg);
        order.push(hopKey);
      }
      hg.count += 1;
    }
    const cli = (task.worker_cli || '').trim();
    const model = (task.worker_model || '').trim();
    const effort = (task.worker_effort || '').trim();
    let key;
    let desc;
    if (cli || model) {
      key = 'w|' + cli + '|' + model + '|' + effort;
      // Plain-language rule (2026-11-03): the group's displayed name goes
      // through the same label map as the per-task line — the grouping KEY
      // keeps the raw combination so distinct combos never merge.
      desc = workProvenanceText({ worker_cli: cli, worker_model: model, worker_effort: effort });
    } else if (task.source === 'skill' && task.skill) {
      key = 's|' + task.skill;
      desc = 'the ' + task.skill + ' skill';
    } else {
      key = 'unrecorded';
      desc = 'unrecorded';
    }
    let group = groups.get(key);
    if (!group) {
      group = { desc, count: 0, working: false };
      groups.set(key, group);
      order.push(key);
    }
    group.count += 1;
    if (!isTerminal(task.state)) group.working = true;
  }
  const real = order.filter((key) => key !== 'unrecorded');
  const keys = real.length && groups.has('unrecorded') ? [...real, 'unrecorded'] : real;
  return keys.map((key) => groups.get(key));
}

/**
 * The conversation-level chip inside .summary: collapsed it is only the
 * plain 'Who worked on this' label (decision 33 parity — no technical names
 * in collapsed text); expanded it lists one line per recorded combination.
 * Returns null when nothing in the conversation was recorded, so pre-wave
 * conversations render byte-identically.
 */
function conversationProvenanceBlock(conv) {
  const groups = conversationProvenanceGroups(conv && conv.tasks);
  if (!groups.length) return null;
  const detailsId = 'conv-provenance-details-' + conv.conversation_id;
  const details = h('div', { class: 'answer-provenance-details', id: detailsId, hidden: true },
    groups.map((group) => h('p', null,
      h('strong', null, group.desc),
      ' — ' + group.count + (group.count === 1 ? ' message' : ' messages') + (group.working ? ' (working now)' : ''))));
  const chip = h('button', {
    class: 'answer-provenance-chip', type: 'button',
    'aria-expanded': 'false', 'aria-controls': detailsId,
    onclick: () => {
      const open = chip.getAttribute('aria-expanded') === 'true';
      chip.setAttribute('aria-expanded', String(!open));
      details.hidden = open;
    },
    onkeydown: (e) => {
      if (e && e.key === 'Escape') {
        chip.setAttribute('aria-expanded', 'false');
        details.hidden = true;
      }
    },
  }, strokeIcon(13, 'currentColor', [
    'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
    'M12 16v-4', 'M12 8h.01',
  ]), 'Who worked on this');
  return h('div', { class: 'answer-provenance conv-provenance', id: 'conv-provenance-' + conv.conversation_id }, chip, details);
}

/** Failover worker attribution (2026-10-30): event payload helpers. */
function workEventPayload(ev) {
  const p = ev && ev.payload;
  return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
}

/** The worker combination that wrote one event — task_telemetry.py's
 *  payload.worker ({cli, model?, effort?}) — or null. Never guessed. */
function workEventWorker(ev) {
  const p = workEventPayload(ev);
  const w = p && p.worker && typeof p.worker === 'object' && !Array.isArray(p.worker) ? p.worker : null;
  const cli = w && typeof w.cli === 'string' ? w.cli.trim() : '';
  if (!cli) return null;
  return {
    cli,
    model: typeof w.model === 'string' ? w.model.trim() : '',
    effort: typeof w.effort === 'string' ? w.effort.trim() : '',
  };
}

/** The ONE line task_telemetry.py writes when a running task's worker changes. */
function workEventSwitch(ev) {
  const p = workEventPayload(ev);
  const s = p ? p.worker_switch : null;
  return s && typeof s === 'object' && !Array.isArray(s) && typeof s.from === 'string' && typeof s.to === 'string' ? s : null;
}

/** D13 (rev 2.2, operator Q6): the free stack waterfall run that wrote one
 *  line — task_telemetry.py's payload.sub_worker ({run, cli?, model?, effort?}) — or
 *  null. Such a line is never a hop event: it nests under its own subheading. */
function workEventSubWorker(ev) {
  const p = workEventPayload(ev);
  const s = p && p.sub_worker && typeof p.sub_worker === 'object' && !Array.isArray(p.sub_worker) ? p.sub_worker : null;
  const run = s && typeof s.run === 'string' ? s.run.trim() : '';
  if (!run) return null;
  const cli = typeof s.cli === 'string' ? s.cli.trim() : '';
  const model = cli && typeof s.model === 'string' ? s.model.trim() : '';
  const effort = cli && typeof s.effort === 'string' ? s.effort.trim() : '';
  return { run, cli, model, effort };
}

/**
 * One task's worker hops: consecutive events grouped by the worker that wrote
 * them. A worker_switch line closes the hop before it; the new hop opens right
 * after the switch line (`after: true`). Unattributed events join the open
 * hop. A hop did work when it wrote a progress step other than the start
 * sentinel 'started' (switch lines excluded) — structural, no text analysis.
 * Display model/effort: the closing switch's snapshot of the row (the served
 * model when the run reported one), else — last hop — the row itself when it
 * names the same CLI, else the hop's own attribution (a pin). Never guessed.
 */
function taskWorkerHops(task) {
  const events = (task && task.events) || [];
  const hops = [];
  let openKey = '';
  const open = (w, idx, after) => {
    hops.push({ w, idx, after, closer: null, didWork: false, model: '', effort: '' });
    openKey = w.cli + '|' + w.model + '|' + w.effort;
  };
  events.forEach((ev, idx) => {
    // D13: a free stack run's line neither opens, closes nor credits a hop,
    // even when a malformed payload also names a worker.
    if (workEventSubWorker(ev)) return;
    const w = workEventWorker(ev);
    const key = w ? w.cli + '|' + w.model + '|' + w.effort : '';
    const sw = workEventSwitch(ev);
    if (sw) {
      if (hops.length) hops[hops.length - 1].closer = sw;
      if (w && key !== openKey) open(w, idx, true);
      return;
    }
    if (w && key !== openKey) open(w, idx, false);
    const p = workEventPayload(ev);
    if (w && ev.kind === 'task.progress' && p && typeof p.step === 'string' && p.step && p.step !== 'started' && hops.length) {
      hops[hops.length - 1].didWork = true;
    }
  });
  const last = hops.length - 1;
  const rowCli = task && typeof task.worker_cli === 'string' ? task.worker_cli.trim() : '';
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  hops.forEach((hop, i) => {
    const snap = hop.closer && hop.closer.from === hop.w.cli ? hop.closer : null;
    const rowSame = i === last && rowCli === hop.w.cli;
    hop.model = str(snap && snap.from_model) || (rowSame ? str(task.worker_model) : '') || hop.w.model;
    hop.effort = str(snap && snap.from_effort) || (rowSame ? str(task.worker_effort) : '') || hop.w.effort;
  });
  return hops;
}

/** One hop's heading — explicit identity (2026-11-09, operator directive): the
 *  helper, model and effort belong in a HEADING, never inline on the Started
 *  line. The task's FIRST hop opens the log with `<helper> · <model> · <effort>
 *  effort` (workProvenanceText's exact format); each later hop with a recorded
 *  identity also uses just `who` (no "Took over — " prefix — a new heading
 *  already means a new helper); a hop whose identity was never recorded keeps
 *  the plain fallback — "Another helper took over", plus the mapped label only
 *  when it differs from the previous hop's label. Never a raw cli token.
 *  workBlock annotates each non-first hop with prevCli; a hop without it is the
 *  first one. Returns null only for a first hop with no recorded identity —
 *  callers drop null children. */
function workHopHeading(hop) {
  if (!hop) return null;
  const who = workProvenanceText({
    worker_cli: hop.w && hop.w.cli, worker_model: hop.model, worker_effort: hop.effort,
  });
  let text = who;
  if (!hop.prevCli) {
    if (!who) return null;
  } else if (who) {
    text = who;
  } else {
    const prev = plainWorkerLabel(hop.prevCli);
    const cur = plainWorkerLabel(hop.w && hop.w.cli);
    const suffix = prev && cur && prev !== cur ? ' (' + cur + ')' : '';
    text = 'Another helper took over' + suffix;
  }
  return h('div', { class: 'work-line work-provenance faded' },
    h('span', { class: 'meta' }, text));
}

/** D13 subheading — parent-level heading only (2026-11-09, operator directive):
 *  returns ONLY the "Background build" heading at the parent indent level
 *  (no .work-sub wrapper, no identity text — that is workSubIdentity's job). */
function workSubHeading(sub) {
  return h('div', { class: 'work-line work-provenance faded work-build-heading' },
    h('span', { class: 'meta' }, 'Background build'));
}

/** NEW (2026-11-09): indented identity line for a free-stack run.
 *  When sub.cli is non-empty: returns a .work-sub containing the identity line
 *  with workProvenanceText({worker_cli: sub.cli, worker_model: sub.model, worker_effort: sub.effort}).
 *  When sub.cli is empty/absent: returns null (no identity line). */
function workSubIdentity(sub) {
  const cli = sub && typeof sub.cli === 'string' ? sub.cli.trim() : '';
  if (!cli) return null;
  const who = workProvenanceText({ worker_cli: sub.cli, worker_model: sub.model, worker_effort: sub.effort });
  if (!who) return null;
  return h('div', { class: 'work-sub' },
    h('div', { class: 'work-line work-provenance faded work-sub-identity' },
      h('span', { class: 'meta' }, who)));
}

/** Hop and/or free stack lines (2026-11-09): each hop's heading before its first
 *  event (or right after the switch line that opened it). Free stack lines:
 *  when a line's `sub.run` differs from the open run (or no run is open), push
 *  ONE heading via workSubHeading(sub) — this sits at the parent level (not in
 *  .work-sub). Then, when that line's `sub.cli` is non-empty and its
 *  `(cli, model, effort)` differs from the last identity shown inside this run, push an
 *  identity line via workSubIdentity(sub) (skip null). Progress lines stay
 *  wrapped in .work-sub as today. Any non-free-stack line or hop heading closes
 *  the open run. Consecutive same-run same-identity lines get no extra heading.
 *  Events keep their own index (fold keys never move); headings carry none.
 *  `afterLine(idx)` returns extra top-level nodes after event `idx` (Glance
 *  lines, 2026-11-10); absent = none. */
function workHopLines(task, hops, renderLine, afterLine) {
  const before = new Map();
  const after = new Map();
  hops.forEach((hop) => (hop.after ? after : before).set(hop.idx, hop));
  const out = [];
  let openRun = '';
  let lastIdentity = '';
  ((task && task.events) || []).forEach((ev, idx) => {
    if (before.has(idx)) { out.push(workHopHeading(before.get(idx))); openRun = ''; lastIdentity = ''; }
    const sub = workEventSubWorker(ev);
    if (sub) {
      const run = sub.run || '';
      const cli = sub.cli || '';
      const model = sub.model || '';
      const effort = sub.effort || '';
      const identityKey = cli + '|' + model + '|' + effort;
      if (run !== openRun) {
        // New run: push Background build heading at parent level (not .work-sub)
        out.push(workSubHeading(sub));
        openRun = run;
        lastIdentity = '';
      }
      if (cli && identityKey !== lastIdentity) {
        // New identity within this run: push identity line (wrapped in .work-sub)
        const ident = workSubIdentity(sub);
        if (ident) { out.push(ident); lastIdentity = identityKey; }
      }
      out.push(h('div', { class: 'work-sub' }, renderLine(ev, idx)));
    } else {
      openRun = '';
      lastIdentity = '';
      out.push(renderLine(ev, idx));
    }
    if (after.has(idx)) { out.push(workHopHeading(after.get(idx))); openRun = ''; lastIdentity = ''; }
    if (afterLine) out.push(...afterLine(idx));
  });
  return out;
}

/** Result copy, structured: shape-classified blocks, each through its component. */
function renderAnswerNodes(text, taskId) {
  const nodes = [];
  renderBlocks(splitAnswerBlocks(text), nodes, 0, null, taskId);
  return nodes;
}

/** Label line as a bold lead (the heading-demotion idiom), inline-parsed
 *  (vi-695d2f20baa8: a label never shows literal `**` — defense in depth
 *  behind the classifier guard); the body re-enters the same dispatch up to
 *  ANSWER_MAX_DEPTH, then renders as plain prose. */
function renderLabelValueBlock(shape, para, nodes, depth) {
  nodes.push(h('p', { class: 'answer' }, h('strong', null, ...parseInlineText(shape.label))));
  if (shape.body && depth < ANSWER_MAX_DEPTH) {
    renderBlocks(splitAnswerBlocks(shape.body), nodes, depth + 1, null, undefined);
  } else if (shape.body) {
    nodes.push(h('p', { class: 'answer' }, ...renderLines(shape.body)));
  }
}

function renderHeadingBlock(shape, para, nodes, depth) {
  nodes.push(h('p', { class: 'answer answer-heading' }, h('strong', null, shape.text)));
  if (shape.rest && depth < ANSWER_MAX_DEPTH) {
    renderBlocks(splitAnswerBlocks(shape.rest), nodes, depth + 1, null, undefined);
  } else if (shape.rest) {
    nodes.push(h('p', { class: 'answer' }, ...renderLines(shape.rest)));
  }
}

function renderListBlock(shape, para, nodes, depth) {
  if (shape.lead) nodes.push(h('p', { class: 'answer' }, ...renderLines(shape.lead)));
  nodes.push(h(shape.ordered ? 'ol' : 'ul', { class: 'answer-list' },
    shape.items.map((item) => {
      if (typeof item === 'string') return h('li', null, ...renderLines(item));
      const children = [...renderLines(item.text)];
      if (item.subs && item.subs.length) {
        children.push(h(shape.ordered ? 'ol' : 'ul', { class: 'answer-list answer-sublist' },
          item.subs.map((s) => h('li', null, ...renderLines(s)))));
      }
      return h('li', null, ...children);
    })));
}

/** Cells carry their column header as data-label (the CSS card transform's
 *  "Label: value" source; absent on header-less tables) and run through
 *  renderLines so inline markdown (links, bold, emphasis) works in cells.
 *  A delimiter-anchored table extracted from a mixed block (vi-1523ed6349b3)
 *  renders its prose lead before the table; prose rest re-enters the same
 *  dispatch after it — the renderHeadingBlock idiom, same depth guard. */
function renderTableBlock(shape, para, nodes, depth) {
  if (shape.lead) nodes.push(h('p', { class: 'answer' }, ...renderLines(shape.lead)));
  const table = h('table', { class: 'answer-table' });
  if (shape.header) {
    table.append(h('thead', null,
      h('tr', null, shape.header.map((cell) => h('th', null, cell)))));
  }
  table.append(h('tbody', null,
    shape.rows.map((row) => h('tr', null,
      row.map((cell, idx) => h('td',
        { 'data-label': shape.header ? shape.header[idx] : null },
        ...renderLines(cell)))))));
  nodes.push(table);
  if (shape.rest && depth < ANSWER_MAX_DEPTH) {
    renderBlocks(splitAnswerBlocks(shape.rest), nodes, depth + 1, null, undefined);
  } else if (shape.rest) {
    nodes.push(h('p', { class: 'answer' }, ...renderLines(shape.rest)));
  }
}

function renderProseBlock(shape, para, nodes, depth) {
  if (looksStructured(para)) noteUnhandledShape(para);
  nodes.push(h('p', { class: 'answer' }, ...renderLines(para)));
}

/** Code is the strongest copy-me shape: a monospace pre plus its own copy
 *  button (same helper and feedback as the answer-level one). */
function renderCodeBlock(block, nodes, depth, taskId) {
  nodes.push(h('pre', { class: 'answer-pre' }, document.createTextNode(block.code)));
  nodes.push(copyAnswerButton(block.code, 'Copy this code'));
}

/** A --- delimited draft region (feedback vi-ee73e9e0c6e4, 2026-11-13): the
 *  worker convention for paste-ready drafts is a header block plus the
 *  verbatim message between standalone rule lines. The region renders as a
 *  boxed panel whose Copy control copies ONLY the draft — raw source
 *  verbatim, markdown markers included (the paste target such as Google Chat
 *  may use them) — while the inner blocks re-enter the same pipeline (the
 *  renderHeadingBlock idiom, depth-guarded). */
function renderDraftBlock(block, nodes, depth, taskId) {
  const inner = [];
  renderBlocks(splitAnswerBlocks(block.raw), inner, depth + 1, null, taskId);
  nodes.push(h('div', { class: 'answer-draft' },
    h('div', { class: 'answer-draft-head' },
      copyAnswerButton(block.raw, 'Copy this message', true)),
    ...inner));
}

// >>> frame-tickets
// Frame tickets (2026-11-23): a live raw-html frame's address carries a
// short-lived ticket the server binds to that frame's exact `d`, never the
// session (the route refuses any request naming `token`). One POST per
// render pass (flushed on a microtask), at most FRAME_TICKETS_MAX_BATCH per
// POST (twin of src/frame-ticket-route.ts). Cached by `d` in memory only and
// reused only during the first half of the server-stated lifetime. No
// ticket means the caller shows the inert static copy. Sliced by
// frame-ticket-client.test.ts and frame-ticket-e2e.test.ts: keep it
// self-contained.
const FRAME_TICKETS_MAX_BATCH = 16;
const frameTicketCache = new Map(); // d -> { ticket, reuseUntilMs }
let frameTicketPending = null; // [{ d, resolve }] until the microtask flush

function requestFrameTicket(d) {
  const hit = frameTicketCache.get(d);
  if (hit && Date.now() < hit.reuseUntilMs) return Promise.resolve(hit.ticket);
  return new Promise((resolve) => {
    if (!frameTicketPending) {
      frameTicketPending = [];
      Promise.resolve().then(flushFrameTickets);
    }
    frameTicketPending.push({ d, resolve });
  });
}

async function flushFrameTickets() {
  const items = frameTicketPending || [];
  frameTicketPending = null;
  const nowMs = Date.now();
  for (const [key, entry] of frameTicketCache) {
    if (entry.reuseUntilMs <= nowMs) frameTicketCache.delete(key);
  }
  for (let i = 0; i < items.length; i += FRAME_TICKETS_MAX_BATCH) {
    const chunk = items.slice(i, i + FRAME_TICKETS_MAX_BATCH);
    const sentAtMs = Date.now();
    let body = null;
    try { body = await postFrameTickets(chunk.map((it) => it.d)); } catch { body = null; }
    const tickets = body && Array.isArray(body.tickets) ? body.tickets : [];
    const ttlS = body && typeof body.ttl_s === 'number' && body.ttl_s > 0 ? body.ttl_s : 0;
    chunk.forEach((it, idx) => {
      const ticket = typeof tickets[idx] === 'string' && tickets[idx] ? tickets[idx] : null;
      if (ticket && ttlS) frameTicketCache.set(it.d, { ticket, reuseUntilMs: sentAtMs + ttlS * 500 });
      it.resolve(ticket);
    });
  }
}

function postFrameTickets(frames) {
  return api('/frames/tickets', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ frames }),
  });
}
// <<< frame-tickets

/**
 * The free-form lane (2026-09-14, operator freedom architecture): a
 * :::raw-html block from splitAnswerBlocks renders in a SANDBOXED iframe —
 * allow-scripts WITHOUT allow-same-origin, so the frame is an opaque origin
 * that can never touch this app's origin, storage or ledger. The frame
 * document is served by GET /frames/raw (frame-route.ts): a srcdoc frame
 * inherits this page's CSP (index.html, default-src 'self'), which a frame
 * meta can only tighten, so model inline styles/scripts were inert; the
 * route's own response CSP (inline style/script) makes the dynamism
 * actually run. That CSP blocks subresource loads but does not stop a
 * document sending data, so the address carries only `d` and a short-lived
 * ticket bound to that exact document (never the session). The node mounts
 * at once and its `src` is filled once, when the ticket arrives. No ticket,
 * or over the encoded budget, falls back to the inert srcdoc render
 * (rawHtmlFrameSrcdoc — the guard-carrying document, since the srcdoc rides
 * no URL budget; its meta CSP keeps it inert under the shell policy)
 * behind a plain-language notice. Fixed generous height, scroll INSIDE the
 * frame — no auto-resize gymnastics in v1. width/height ride HTML
 * presentation attributes, not a style attribute (the app CSP blocks inline
 * style attributes — copy-fallback precedent).
 */
function renderRawHtmlBlock(block, nodes, depth, taskId) {
  const staticCopy = (notice) => [
    h('p', { class: 'answer' }, notice),
    h('iframe', {
      class: 'answer-raw-frame',
      sandbox: 'allow-scripts',
      // rawHtmlFrameSrcdoc (round 4): the guard-carrying document — the
      // srcdoc rides no URL budget, so the U-EXFIL guard stays inline here
      // while the route path gets it injected server-side.
      srcdoc: rawHtmlFrameSrcdoc(block.html),
      width: '100%',
      height: '260',
      title: 'Custom answer view',
    }),
  ];
  const src = rawHtmlFrameSrc(block.html);
  if (!src) {
    nodes.push(...staticCopy('This custom view is too large for its live frame, so it is shown as a static copy.'));
    return;
  }
  const frame = h('iframe', {
    class: 'answer-raw-frame',
    sandbox: 'allow-scripts',
    loading: 'eager',
    width: '100%',
    height: '260',
    title: 'Custom answer view',
  });
  nodes.push(frame);
  requestFrameTicket(src.slice(src.indexOf('?d=') + 3)).then((ticket) => {
    if (!ticket) {
      frame.replaceWith(...staticCopy('This custom view could not load live, so it is shown as a static copy.'));
      return;
    }
    if (!frame.getAttribute('src')) frame.setAttribute('src', src + '&ft=' + encodeURIComponent(ticket));
  });
}

/**
 * Inline attachment image block (2026-10-30, :::img lane): renders a task's
 * attachment as an inline image using an authenticated blob: URL. The CSP
 * (index.html: img-src 'self' blob:) allows blob: URLs; the attachment endpoint
 * requires Authorization Bearer, so a plain <img src> cannot load it. This
 * renderer fetches the attachment with the session token, creates a blob: URL,
 * and inlines it. Tap/click opens the existing image overlay (openAttachment).
 * Graceful fallback: no taskId or no name → plain prose line; non-image
 * extension → prose fallback without fetch; any fetch error → 'Photo unavailable'
 * prose line (never a broken image icon).
 */
function renderAttachImageBlock(block, nodes, depth, taskId) {
  const name = block && block.name ? String(block.name).trim() : '';
  if (!taskId || !name) {
    nodes.push(h('p', { class: 'answer' }, name || 'Image attachment'));
    return;
  }
  const ext = attachmentExtension(name).toLowerCase();
  if (!IMAGE_EXTENSIONS.includes(ext)) {
    nodes.push(h('p', { class: 'answer' }, 'Photo unavailable: ' + name));
    return;
  }
  const container = h('div', { class: 'answer-inline-img' });
  const img = h('img', { alt: name });
  container.append(img);
  nodes.push(container);
  (async () => {
    const headers = {};
    const token = getToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    let res;
    try {
      res = await fetch(API + '/tasks/' + encodeURIComponent(taskId) + '/attachments/' + encodeURIComponent(name), { headers });
    } catch {
      container.replaceWith(h('p', { class: 'answer' }, 'Photo unavailable: ' + name));
      return;
    }
    if (res.status === 401) {
      clearSession();
      showLogin('Your session expired. Sign in again.');
      container.replaceWith(h('p', { class: 'answer' }, 'Photo unavailable: ' + name));
      return;
    }
    if (!res.ok) {
      container.replaceWith(h('p', { class: 'answer' }, 'Photo unavailable: ' + name));
      return;
    }
    const blob = await res.blob();
    img.src = URL.createObjectURL(blob);
    img.onclick = () => openAttachment(taskId, name);
  })();
}

/**
 * Registration of structured shapes the typed components did not capture
 * (operator ask, vi-35a4487d5c04). Detection is automatic and local-only:
 * localStorage key `vi.answer-shapes`, fingerprint -> { count, lastSeen,
 * example (<=200 chars) }, capped at 50 entries. Promotion into
 * ANSWER_COMPONENTS is a human/agent decision — nothing here rewrites
 * rendering by itself. Counts are render-driven: the conversation
 * render-signature guard keeps a stable answer from re-counting on polls.
 */
const LS_SHAPES = 'vi.answer-shapes';
const SHAPES_CAP = 50;
const SHAPES_EXAMPLE_MAX = 200;
const notedFingerprints = new Set();

function noteUnhandledShape(para) {
  const fp = shapeFingerprint(para);
  if (!fp) return;
  let store = {};
  try { store = JSON.parse(localStorage.getItem(LS_SHAPES) || '{}') || {}; } catch { store = {}; }
  if (typeof store !== 'object' || Array.isArray(store)) store = {};
  const isNew = !Object.prototype.hasOwnProperty.call(store, fp);
  store[fp] = isNew
    ? { count: 1, lastSeen: new Date().toISOString(), example: para.slice(0, SHAPES_EXAMPLE_MAX) }
    : { count: (store[fp].count || 0) + 1, lastSeen: new Date().toISOString(), example: store[fp].example };
  const keys = Object.keys(store);
  if (keys.length > SHAPES_CAP) {
    // Evict the least-recurring fingerprint; ties break to the oldest lastSeen.
    keys.sort((a, b) => (store[a].count - store[b].count) ||
      String(store[a].lastSeen).localeCompare(String(store[b].lastSeen)));
    for (const k of keys.slice(0, keys.length - SHAPES_CAP)) delete store[k];
  }
  try { localStorage.setItem(LS_SHAPES, JSON.stringify(store)); } catch { /* private mode */ }
  if (isNew && !notedFingerprints.has(fp)) {
    notedFingerprints.add(fp);
    console.info('[vi] unhandled answer shape registered: ' + fp);
  }
}

/**
 * Copy `text` to the clipboard. navigator.clipboard.writeText in a secure
 * context; on absence OR rejection the synchronous fallback (offscreen
 * textarea -> select() -> execCommand('copy')). Success swaps the glyph to a
 * check + "Copied" for ~1.6 s (restore() puts the original back); failure
 * shows the notice and restores immediately. Byte parity: callers pass the
 * RAW source string, never DOM-flattened text. `copiedChildren` (2026-11-13)
 * replaces the default lone check icon in the success state so a labeled
 * button keeps its label ("Copied") instead of collapsing to the glyph.
 */
function copyAnswerText(text, button, restore, copiedChildren) {
  const succeed = () => {
    button.replaceChildren(...(copiedChildren || [checkIcon(16, 'currentColor')]));
    button.setAttribute('aria-label', 'Copied');
    button.setAttribute('title', 'Copied');
    if (button._copyTimer) clearTimeout(button._copyTimer);
    button._copyTimer = setTimeout(restore, 1600);
  };
  const fail = (err) => {
    showNotice('Could not copy: ' + (err && err.message ? err.message : 'unknown error'));
    restore();
  };
  const legacyCopy = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    // CSSOM property API, not a style attribute (default-src 'self' CSP —
    // same precedent as signOutBlock's wrap.style.padding).
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(succeed, () => {
      if (legacyCopy()) succeed(); else fail(new Error('clipboard unavailable'));
    });
  } else {
    if (legacyCopy()) succeed(); else fail(new Error('clipboard unavailable'));
  }
}

/** The copy control shared by the answer turn and each code block. The answer
 *  turn passes withText (feedback vi-bbe47c8dd244, 2026-11-13): an icon-only
 *  glyph under the answer was missed on the phone, so that one control now
 *  carries a visible "Copy" label that flips to "Copied" on success. The
 *  code-block control stays icon-only. */
function copyAnswerButton(text, label, withText) {
  const copyLabel = label || 'Copy this answer';
  const restore = () => {
    btn.replaceChildren(copyIcon(16, 'currentColor'),
      ...(withText ? [h('span', { class: 'copy-label' }, 'Copy')] : []));
    btn.setAttribute('aria-label', copyLabel);
    btn.setAttribute('title', copyLabel);
  };
  const btn = h('button', {
    class: withText ? 'linkish with-icon copy-answer' : 'linkish icon-btn copy-answer',
    type: 'button',
    'aria-label': copyLabel, title: copyLabel,
  }, copyIcon(16, 'currentColor'),
    ...(withText ? [h('span', { class: 'copy-label' }, 'Copy')] : []));
  btn.addEventListener('click', () => copyAnswerText(text, btn, restore,
    withText ? [checkIcon(16, 'currentColor'), h('span', { class: 'copy-label' }, 'Copied')] : null));
  return btn;
}

// ---------------------------------------------------------------------------
// Tiered answer card (2026-09-13, vi-ffb0a6d3cb44): answers estimated at
// >15 rendered lines collapse behind an IN SHORT lead + section chips + a
// quiet disclosure. Two versions since 2026-09-13 (vi-6ff65d97f391): the lead
// is the stored task.result_short (worker-written, never capped) when present,
// else answerTier()'s uncapped deterministic fallback lead. The detail holds
// the full renderBlocks output (the complete long answer); the Copy button
// stays OUTSIDE it so it works while collapsed. tier/words come from
// answerTier() in answer-shapes.js (loaded before this file).
// ---------------------------------------------------------------------------

function setAnswerOpen(taskId, toggle, labelText, detail, open) {
  if (open) state.expandedAnswers.add(taskId);
  else state.expandedAnswers.delete(taskId);
  toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  detail.hidden = !open;
  labelText.data = open ? 'Hide full answer' : 'Show full answer';
}

/**
 * The tiered card's section chips: at most four, at least two (fewer than two
 * returns null — a one-chip row is noise). An anchor is either
 * `{ shape, startIndex }` (markdown: the classified block at that index of the
 * detail nodes) or `{ text, node }` (structured: the item card itself), so both
 * detail sources share one chip implementation, one scroll, one flash.
 */
function chipRow(anchors, detailNodes, taskId, toggle, labelText, detail) {
  const chips = [];
  for (const a of anchors) {
    if (chips.length >= 4) break;
    // An anchor carries its own label (structured data: the item name) or a
    // classified shape (markdown: the block the chip jumps to). The count
    // suffix is applied AFTER truncation, exactly as before.
    let text = null;
    let count = '';
    if (a.text) text = a.text;
    else if (a.shape && a.shape.kind === 'heading') text = a.shape.text;
    else if (a.shape && a.shape.kind === 'label-value') text = a.shape.label.replace(/:\s*$/, '');
    else if (a.shape && a.shape.kind === 'list' && a.shape.lead) {
      text = a.shape.lead.replace(/:\s*$/, '');
      count = ' (' + a.shape.items.length + ')';
    } else continue;
    text = stripInlineMarkers(text).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (text.length > 24) text = text.slice(0, 24).replace(/\s+\S*$/, '') + '…';
    chips.push({ text: text + count, startIndex: a.startIndex, node: a.node });
  }
  if (chips.length < 2) return null;
  return h('div', { class: 'chip-row' }, chips.map((c) => h('button', {
    class: 'chip', type: 'button',
    onclick: () => {
      if (detail.hidden) setAnswerOpen(taskId, toggle, labelText, detail, true);
      // Structured anchors point at the element itself (a card inside the
      // swipe row); markdown anchors point at an index into detailNodes.
      const target = c.node || detailNodes[c.startIndex];
      if (!target) return;
      const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
      target.style.transition = 'background-color 0.8s';
      target.classList.add('chip-flash');
      if (target._chipTimer) clearTimeout(target._chipTimer);
      target._chipTimer = setTimeout(() => { target.classList.remove('chip-flash'); }, 1100);
    },
  }, c.text)));
}

/**
 * The tiered card's DOM, shared by both detail sources (markdown blocks and
 * structured data): the IN SHORT card, its section chips, the disclosure toggle
 * and the disclosure itself. Extracted from tieredAnswerNodes in P2 — a second
 * copy of this DOM is how the two paths would drift (aria wiring, open/closed
 * state, chip behaviour).
 */
function tieredCardNodes(task, tier, detailNodes, anchors, lead) {
  // Open/closed comes from state first: the poll re-renders the conversation
  // on signature change, and a hardcoded collapsed state would silently
  // fold an answer the operator already opened (same idiom as workBlock).
  const open = state.expandedAnswers.has(task.task_id);
  const labelText = document.createTextNode(open ? 'Hide full answer' : 'Show full answer');

  // Partition detailNodes: photo containers (answer-inline-img) together with
  // their following text up to the next photo/heading render visibly between
  // the IN SHORT card and the toggle; remaining nodes go into the hidden detail.
  // CRITICAL: anchors/chipRow index the ORIGINAL detailNodes array
  // (detailNodes[c.startIndex]) — keep indexing the full original array; only
  // the append to .answer-detail-inner is filtered.
  const headingIndices = new Set();
  if (Array.isArray(anchors)) {
    for (const a of anchors) {
      if (a && a.shape && a.shape.kind === 'heading' && typeof a.startIndex === 'number') {
        headingIndices.add(a.startIndex);
      }
    }
  }

  function isPhotoNode(n) {
    if (!n) return false;
    if (n.classList && n.classList.contains('answer-inline-img')) return true;
    if (n.attrs && typeof n.attrs['class'] === 'string' && n.attrs['class'].split(' ').includes('answer-inline-img')) return true;
    return false;
  }

  function isHeadingNode(n, idx) {
    if (!n) return false;
    if (headingIndices.has(idx)) return true;
    const tag = (n.tagName || n.tag || '').toUpperCase();
    if (/^H[1-6]$/.test(tag)) return true;
    if (n.classList && (n.classList.contains('heading') || n.classList.contains('answer-heading'))) return true;
    if (n.attrs && typeof n.attrs['class'] === 'string' && (n.attrs['class'].split(' ').includes('heading') || n.attrs['class'].split(' ').includes('answer-heading'))) return true;
    return false;
  }

  const photoGroupNodes = [];
  const hoistedIndices = new Set();
  let inPhotoHoist = false;

  for (let i = 0; i < detailNodes.length; i++) {
    const node = detailNodes[i];
    if (isPhotoNode(node)) {
      inPhotoHoist = true;
      photoGroupNodes.push(node);
      hoistedIndices.add(i);
    } else if (isHeadingNode(node, i)) {
      inPhotoHoist = false;
    } else if (inPhotoHoist) {
      photoGroupNodes.push(node);
      hoistedIndices.add(i);
    }
  }

  const nonPhotoNodes = detailNodes.filter((_, idx) => !hoistedIndices.has(idx));

  const detail = h('div', {
    class: 'answer-detail', id: 'answer-detail-' + task.task_id, hidden: !open,
  }, h('div', { class: 'answer-detail-inner' }, ...nonPhotoNodes));

  const toggle = h('button', {
    class: 'linkish answer-toggle', type: 'button',
    'aria-expanded': open ? 'true' : 'false',
    'aria-controls': 'answer-detail-' + task.task_id,
    onclick: () => setAnswerOpen(task.task_id, toggle, labelText, detail, !state.expandedAnswers.has(task.task_id)),
  },
    chevron(12, 'currentColor', 'M9 6l6 6-6 6', 'answer-chevron'),
    h('span', null, labelText),
    h('span', { class: 'meta' }, ' · ' + tier.words + ' words'));

  const card = h('div', { class: 'tldr' },
    h('p', { class: 'tldr-lead' }, h('span', { class: 'tldr-tag' }, 'IN SHORT'), lead));
  const chips = chipRow(anchors, detailNodes, task.task_id, toggle, labelText, detail);
  if (chips) card.append(chips);

  // Photo group: visible between card and toggle, preserves original order
  const photoGroup = photoGroupNodes.length
    ? h('div', { class: 'answer-photo-group' }, ...photoGroupNodes)
    : null;

  return photoGroup ? [card, photoGroup, toggle, detail] : [card, toggle, detail];
}

/** `summaryText` arrives pre-stripped by answerRegionParts (leading producer
 *  `[pa assert]` lines removed) — this helper never re-reads result_summary. */
function tieredAnswerNodes(task, tier, summaryText) {
  const detailNodes = [];
  const anchors = [];
  renderBlocks(splitAnswerBlocks(summaryText), detailNodes, 0, (shape) => {
    anchors.push({ shape, startIndex: detailNodes.length });
  }, task.task_id);
  // Stored short version first (schema v8): a worker-written standalone
  // summary, never capped. Rows completed before --short existed have no
  // stored value and fall back to the uncapped deterministic lead.
  const lead = task.result_short && task.result_short.trim()
    ? stripAnswerMarkers(task.result_short) : tier.lead;
  return tieredCardNodes(task, tier, detailNodes, anchors, lead);
}

/**
 * P2: the tiered card over a STRUCTURED answer (SPEC §2.5) — the same DOM as
 * tieredAnswerNodes, built by the same tieredCardNodes, with the structured view
 * behind the disclosure instead of the markdown blocks. Returns null when there
 * is nothing to disclose (an empty detail would open onto a blank panel); the
 * caller then renders the answer flat. The lead is the worker's stored short
 * version, else the structured recommendation, else the deterministic lead from
 * the summary — never the recommendation twice.
 */
function tieredStructuredNodes(task, data, tier) {
  const detail = structuredDetail(data, task);
  if (!detail.nodes.length) return null;
  const lead = task.result_short && task.result_short.trim()
    ? stripAnswerMarkers(task.result_short)
    : (structuredLeadText(data) || tier.lead);
  return tieredCardNodes(task, tier, detail.nodes, detail.anchors, lead);
}

/**
 * Playback engines for voice-turn recordings, keyed by task_id and kept
 * outside the DOM entirely. renderConversationBody does a full
 * teardown/rebuild of the turn log (body.replaceChildren) the moment the
 * task's conversationSignature changes — state/updated_at flip the instant
 * transcription finishes, which can land mid-playback. Without this map, that
 * rebuild calls a fresh audioPlayer() that has no idea a recording is already
 * playing, orphaning the old <audio> and the button the user just tapped
 * (the "button disappears mid-playback" bug). Keeping {audio, objectUrl}
 * here means a rebuilt button finds the same live Audio instance and just
 * re-renders its current state instead of restarting or losing it.
 */
const audioPlayerState = new Map(); // taskId -> { audio: HTMLAudioElement, objectUrl: string, restore: Function }

/**
 * Shared playback cleanup for ONE voice recording — the single exit path
 * from a playing recording, used by the stop tap, `ended`, the error paths
 * and every navigation away from the conversation detail view: pauses the
 * audio, revokes the blob URL, drops the audioPlayerState entry and
 * restores the button to its idle "Play recording" state, so an orphaned
 * <audio> can never keep playing after its view is gone.
 */
function stopAudioFor(taskId) {
  const entry = audioPlayerState.get(taskId);
  if (!entry) return;
  audioPlayerState.delete(taskId);
  try { if (entry.audio && !entry.audio.paused) entry.audio.pause(); } catch { /* element already gone */ }
  try { if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl); } catch { /* already revoked */ }
  if (typeof entry.restore === 'function') entry.restore();
}

/**
 * stopAudioFor for every live recording at once — the view-transition
 * cleanup. Called when leaving the conversation detail view (renderView)
 * and on any direct route to the login view (showLogin).
 */
function stopAllAudio() {
  for (const taskId of Array.from(audioPlayerState.keys())) stopAudioFor(taskId);
}

/**
 * "Play recording" for a voice-sourced turn — available the moment the
 * upload lands (state transcribing) and unchanged once transcription
 * finishes, since GET /tasks/:id/audio serves the same file either way.
 * Lazy: the audio is fetched only on tap, not for every voice turn a
 * conversation renders. Renders one compact toggle button (play <-> stop),
 * matching the other .act-row icon buttons — the <audio> element is a
 * playback engine only and is never attached to the visible DOM.
 */
function audioPlayer(taskId) {
  const btn = h('button', {
    class: 'act act-quiet with-icon audio-play-btn', type: 'button',
    'aria-label': 'Play recording',
  }, playIcon(16, 'currentColor'), 'Play recording');

  const setIdleUi = () => { btn.replaceChildren(playIcon(16, 'currentColor'), 'Play recording'); btn.setAttribute('aria-label', 'Play recording'); btn.disabled = false; };
  const setPlayingUi = () => { btn.replaceChildren(stopIcon(16, 'currentColor'), 'Stop'); btn.setAttribute('aria-label', 'Stop playback'); btn.disabled = false; };
  const setLoadingUi = () => { btn.replaceChildren(playIcon(16, 'currentColor'), 'Play recording'); btn.setAttribute('aria-label', 'Play recording'); btn.disabled = true; };

  const existing = audioPlayerState.get(taskId);
  if (existing && existing.audio) {
    // A re-render just rebuilt this button while the recording is still
    // loaded (possibly still playing) — reattach to the same Audio instead
    // of fetching again, and rebind the listeners to THIS button since the
    // old button's DOM node is gone.
    const audio = existing.audio;
    // A rebuild re-rendered the button: cleanup must restore THIS one now.
    existing.restore = setIdleUi;
    audio.onplay = setPlayingUi;
    audio.onpause = setIdleUi;
    audio.onended = () => stopAudioFor(taskId);
    (audio.paused ? setIdleUi : setPlayingUi)();
    btn.addEventListener('click', () => {
      if (audio.paused) {
        audio.play().catch(() => showNotice('Could not play the recording — try again.'));
      } else {
        stopAudioFor(taskId);
      }
    });
    return btn;
  }

  btn.addEventListener('click', async () => {
    // The button was rebuilt as idle but a playback this button's taskId
    // started may still be live (no re-render happened to rebind it) — a
    // tap on the "Stop"-labelled button must STOP, never re-fetch + replay.
    const live = audioPlayerState.get(taskId);
    if (live && live.audio && !live.audio.paused) { stopAudioFor(taskId); return; }
    setLoadingUi();
    // Claim the slot BEFORE the network fetch: a navigation while the blob
    // download is in flight runs stopAllAudio(), which deletes this claim —
    // so the resume below can see the user left and discard the fetched
    // blob instead of starting orphaned playback outside the view.
    audioPlayerState.set(taskId, { audio: null, objectUrl: null, restore: setIdleUi });
    try {
      const url = await fetchAudioUrl(taskId);
      const claim = audioPlayerState.get(taskId);
      if (!claim || claim.audio) {
        // Left the conversation mid-fetch (claim gone) or a newer tap
        // superseded this one: discard the fetched blob, never play it.
        URL.revokeObjectURL(url);
        return;
      }
      claim.audio = new Audio(url);
      claim.objectUrl = url;
      const audio = claim.audio;
      audio.onplay = setPlayingUi;
      audio.onpause = setIdleUi;
      audio.onended = () => stopAudioFor(taskId);
      audio.addEventListener('error', () => {
        stopAudioFor(taskId);
        showNotice('Could not play the recording — try again.');
      });
      await audio.play();
    } catch (e) {
      stopAudioFor(taskId);
      showNotice(e instanceof ApiError && e.status === 404
        ? 'Recording not available.'
        : 'Could not load the recording — try again.');
    }
  });
  return btn;
}

/**
 * Markdown markers stripped to plain text, for spots that cannot hold DOM
 * structure: the list row's clamped snippet and the conversation title's
 * first sentence.
 */
function stripInlineMarkers(text) {
  let s = String(text || '');
  s = s.replace(/\*\*([^*]+?)\*\*/g, '$1').split('**').join('');
  s = s.replace(/(^|[\s(])([*_])(?!\2)(\S(?:.*?\S)?)\2(?=[\s).,;:!?]|$)/g, '$1$3');
  s = s.replace(/^#{1,6}\s+/, '');
  return s;
}

/**
 * Producer-internal leading `[pa assert]` lines are display-only plumbing:
 * the daily-mail-brief producer pins its liveness assert as line 1 of
 * result_summary, and no operator surface may show it. Strips ONLY leading
 * matching lines (plus the blank lines that follow them) — an assert anywhere
 * else in the text is content and survives. Storage and the copy button stay
 * raw (Telegram byte parity). The `:::img` marker lines (inline attachment
 * images) are also dropped so display snippets and toasts never show the raw
 * marker — the renderer handles those blocks separately; when any were removed
 * the result is whitespace-collapsed (a stripped line leaves a gap, not a
 * blank line in the snippet). SNIPPETS ONLY — the full-answer render path
 * reads through stripProducerLogLines instead, which keeps the markers the
 * block renderer needs (2026-10-30, vi-0cdb971e0153).
 */

/**
 * Producer-internal leading `[pa assert]` lines are display-only plumbing:
 * the daily-mail-brief producer pins its liveness assert as line 1 of
 * result_summary, and no operator surface may show it. Strips ONLY leading
 * matching lines (plus the blank lines that follow them) — an assert anywhere
 * else in the text is content and survives. The pre-:::img lane
 * stripInternalLogLines, restored under its own name for the FULL-ANSWER
 * render path: `:::img` markers and the newline structure pass through
 * byte-identical so splitAnswerBlocks + renderAttachImageBlock can render the
 * inline images and every fence/table/paragraph keeps its shape
 * (2026-10-30, vi-0cdb971e0153). Storage and the copy button stay raw.
 */
function stripProducerLogLines(text) {
  const lines = String(text || '').split('\n');
  let i = 0;
  while (i < lines.length && /^\[pa assert\]/.test(lines[i])) i++;
  while (i < lines.length && !lines[i].trim()) i++;
  return lines.slice(i).join('\n');
}

function stripInternalLogLines(text) {
  const s = String(text || '');
  const hadImg = /^:::img\s+\S/m.test(s);
  const stripped = s.replace(/^:::img\s+.*$/gm, '');
  const lines = stripped.split('\n');
  let i = 0;
  while (i < lines.length && /^\[pa assert\]/.test(lines[i])) i++;
  if (!i) {
    return hadImg ? stripped.replace(/\s+/g, ' ').trim() : s;
  }
  while (i < lines.length && !lines[i].trim()) i++;
  const out = lines.slice(i).join('\n');
  return hadImg ? out.replace(/\s+/g, ' ').trim() : out;
}

/**
 * The list row's clamped 3-line snippet: same structural read as
 * renderAnswerNodes, flattened to plain text. A detected list becomes its
 * items "; "-joined into one readable run instead of raw numbered markers.
 */
function plainAnswerSnippet(text) {
  return paragraphs(text).map(plainParagraphText).join(' ').replace(/\s+/g, ' ').trim();
}

function plainParagraphText(para) {
  const lines = para.split('\n');
  const heading = /^#{1,6}\s+(.+)$/.exec(lines[0].trim());
  if (heading) {
    const rest = lines.slice(1).join(' ').trim();
    return stripInlineMarkers(heading[1]) + (rest ? ': ' + plainParagraphText(rest) : '');
  }
  const list = lineDashSplit(para) || splitList(para);
  if (list) {
    const lead = list.lead ? stripInlineMarkers(list.lead) + ' ' : '';
    return lead + list.items.map((it) => stripInlineMarkers(it.replace(/\n/g, ' '))).join('; ');
  }
  return stripInlineMarkers(para.replace(/\n/g, ' '));
}

/**
 * The conversation's three summary lines (AI-222). The SERVER never derives:
 * it returns the worker-set values or null, and this is the whole fallback.
 * One helper, two callers (conversationRow, renderConversationBody) — a second
 * derivation is how the row and the header drift apart.
 */
function conversationLines(conv) {
  const setTitle = String(conv.title || '').trim();
  const setRecap = String(conv.recap || '').trim();
  const setNext = String(conv.next_action || '').trim();
  const summary = stripInternalLogLines(conv.result_summary);
  const hasSummary = !!(summary && summary.trim());
  const answer = hasSummary ? plainAnswerSnippet(summary) : '';
  const lead = hasSummary ? firstSentence(summary) : '';
  const title = setTitle || lead || String(conv.request_text || '').trim();
  // A worker-set recap is shown as-is — never stripped. Only the DERIVED recap
  // dedupes: under a set title the answer snippet often repeats the title's
  // own opening words, and under a derived title stripLead drops the lead.
  const recap = setRecap || (setTitle ? stripTitleEcho(answer, setTitle) : stripLead(answer, lead));
  const nextAction = setNext || (conv.pending_input_count > 0 ? 'Needs your answer' : '');
  return { title: title, recap: recap, nextAction: nextAction, needsYou: conversationNeedsYou(conv) };
}

/** Drop `lead` from the front of `full` so a derived title is not repeated as
 *  the first words of the derived recap. Leaves `full` alone when it does not
 *  start with the lead (a truncated or colon-trimmed first sentence). */
function stripLead(full, lead) {
  const f = String(full || '').trim();
  const l = String(lead || '').trim();
  if (!l) return f;
  for (const candidate of [l, l + ':']) {
    if (f.startsWith(candidate)) {
      return f.slice(candidate.length).replace(/^[\s.:;,\u2013\u2014-]+/, '').trim();
    }
  }
  return f;
}

/**
 * Drop a repeated title prefix from the DERIVED recap \u2014 a set title is often
 * the answer's own opening words ("Nightly review \u00b7 3 Oct What happened\u2026").
 * The match is a word-boundary prefix of the title (its first 5
 * whitespace-separated words; titles shorter than 3 words never strip, so a
 * tiny title cannot swallow a whole recap), then leading separators trim.
 * An empty remainder falls back to '' \u2014 no recap line at all.
 */
function stripTitleEcho(recap, title) {
  const words = String(title || '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 3) return recap;
  const prefix = words.slice(0, Math.min(5, words.length)).join(' ');
  const r = String(recap || '');
  if (!r.startsWith(prefix)) return recap;
  const next = r.charAt(prefix.length);
  if (next && /\S/.test(next)) return recap; // mid-word: a different word, not an echo
  return r.slice(prefix.length).replace(/^[\s.:;,\u2013\u2014-]+/, '').trim();
}

/** What the operator asked in this turn: the (possibly cleaned) request text,
 *  else the raw transcript, never the plumbing placeholder. A voice turn's raw
 *  words stay one tap away through originalWordsNodes. */
function turnText(task) {
  const request = String(task.request_text || '').trim();
  if (request && request !== '(voice recording)') return request;
  const transcript = typeof task.transcript === 'string' ? task.transcript.trim() : '';
  if (transcript) return transcript;
  return 'Transcribing your recording…';
}

/** Check if a turn has photos: either via :::img markers in result_summary
 *  or via result-*.jpg attachments not referenced by markers. */
function turnHasPhotos(task) {
  const summary = task.result_summary || '';
  if (/^:::img\s+\S/m.test(summary)) return true;
  return resultPhotoNames(task).length > 0;
}

/** The one label every operator-facing use of a machine-written request text
 *  shows instead (2026-09-28, D6). A system turn's `request_text` IS the
 *  reminder's machine-authored prompt — it must never reach a sink that renders
 *  it, so no turnText-derived sink may show it. */
const SYSTEM_TURN_LABEL = 'Automatic follow-up';

/** WP-L readable triggers (2026-11-06): the ONE label for what a turn asked.
 *  A system (machine-written) turn shows its user-readable trigger summary —
 *  what this follow-up IS, in plain language, carried on the newest
 *  task.received payload (`trigger`, detail entry `trigger`) — falling back to
 *  SYSTEM_TURN_LABEL when the producer passed none. Operator turns show the
 *  request text as today. Every request-area sink routes through here: the
 *  said-line, the recap header's prompt + aria-label, and the feedback sheet
 *  titles. The machine prompt itself NEVER renders (D6). */
function turnRequestLabel(task) {
  if (task && task.system_turn) {
    const trigger = typeof task.trigger === 'string' ? task.trigger.trim() : '';
    return trigger || SYSTEM_TURN_LABEL;
  }
  return turnText(task);
}

/** The one label for a conversation's LIVE detached free stack waterfall run
 *  (2026-10-28). It is the LISTING chip only: the dedicated orchestration turn
 *  retired the same day (the run is an internal construct of the operator
 *  turn, so there is no turn row to chip), and a run's progress renders in
 *  the served turn's own work log. */
const ORCHESTRATION_TURN_LABEL = 'Working in the background';

/** True when a voice turn's displayed request differs from what was said —
 *  the routing worker tidied it (task_request.py clean). The transcript is
 *  immutable; the operator keeps it one tap away. */
function hasDistinctOriginal(task) {
  if (!task || task.source !== 'voice') return false;
  const transcript = typeof task.transcript === 'string' ? task.transcript.trim() : '';
  const request = String(task.request_text || '').trim();
  if (!transcript || !request || request === '(voice recording)') return false;
  return transcript !== request;
}

/** "Your exact words" disclosure under a tidied voice turn; [] otherwise.
 *  Open/closed rides state.expandedOriginals so a re-render never folds it. */
function originalWordsNodes(task) {
  if (!hasDistinctOriginal(task)) return [];
  const id = 'said-original-' + task.task_id;
  const open = state.expandedOriginals.has(task.task_id);
  const label = document.createTextNode(open ? 'Hide your exact words' : 'Your exact words');
  const detail = h('p', { class: 'meta said-original', id, hidden: !open }, task.transcript.trim());
  const toggle = h('button', {
    class: 'linkish said-original-toggle', type: 'button',
    'aria-expanded': open ? 'true' : 'false',
    'aria-controls': id,
    onclick: () => {
      const nowOpen = !state.expandedOriginals.has(task.task_id);
      if (nowOpen) state.expandedOriginals.add(task.task_id);
      else state.expandedOriginals.delete(task.task_id);
      toggle.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
      detail.hidden = !nowOpen;
      label.data = nowOpen ? 'Hide your exact words' : 'Your exact words';
    },
  }, label);
  return [toggle, detail];
}

function clockTime(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return String(iso ?? '');
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function replyTimeLabel(iso, nowMs) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const replyDate = new Date(t);
  const now = new Date(nowMs ?? Date.now());
  const sameDay = replyDate.toDateString() === now.toDateString();
  const timeStr = replyDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return timeStr;
  const yearDiff = replyDate.getFullYear() !== now.getFullYear();
  const dateStr = replyDate.toLocaleDateString([], {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(yearDiff ? { year: 'numeric' } : {}),
  });
  return `${dateStr}, ${timeStr}`;
}

function replyTimestamp(task) {
  if (!task.result_summary) return null;
  const events = task.events || [];
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.kind === 'task.completed' && ev.ts) return ev.ts;
    if (ev.kind === 'task.result_ready' && ev.ts) return ev.ts;
  }
  const answeredStates = ['done', 'answered'];
  if (answeredStates.includes(task.state) && task.updated_at) return task.updated_at;
  return null;
}

// ---------------------------------------------------------------------------
// Turn timing (2026-12-06 turn-timing) — one always-on readout per finished
// turn: when it was asked, when the reply landed, how long it ran in all.
// Pure client-side computation over the data the 4-second poll already
// delivers; no server change, no new API field. Unparsable or missing stamps
// degrade quietly: the line is omitted, never rendered as NaN.
// ---------------------------------------------------------------------------

/** The progress-event filter that counts as work: live_input echoes and
 *  steer/turn-group markers are never work. ONE predicate, shared by
 *  workBlock()'s update count and turnTiming()'s work start, so the two
 *  spans can never diverge. */
function isWorkProgressEvent(e) {
  return e && e.kind === 'task.progress'
    && !(e.payload && typeof e.payload === 'object' && e.payload.live_input)
    && !isSteerMarkerEvent(e);
}

/** A bare clock stamp in replyTimeLabel's own words (no date, unpadded
 *  hour), so every stamp the timing feature shows reads the same. */
function timingStamp(ms) {
  return ms === null || ms === undefined ? '' : replyTimeLabel(new Date(ms).toISOString(), ms);
}

/**
 * The turn's timing (2026-12-06 turn-timing), computed from the task row:
 *   askedMs — earliest turn_requests[].created_at on a batched turn (the
 *     anchor is the LAST message of the batch, so its created_at alone lies),
 *     else task.created_at (a machine turn's trigger time)
 *   startMs — first real work step (isWorkProgressEvent), else created_at
 *   replyMs — replyTimestamp(task) parsed; null without an answer
 *   endMs   — updated_at on a terminal turn, now on a live one
 *   queueMs / workMs / totalMs — the spans; null where a bound is unknown
 */
function turnTiming(task) {
  if (!task || typeof task !== 'object') return null;
  const parse = (v) => { const t = Date.parse(v); return Number.isNaN(t) ? null : t; };
  let askedMs = null;
  const reqs = Array.isArray(task.turn_requests) ? task.turn_requests : [];
  if (reqs.length >= 2) {
    for (const r of reqs) {
      const t = parse(r && r.created_at);
      if (t !== null && (askedMs === null || t < askedMs)) askedMs = t;
    }
  }
  if (askedMs === null) askedMs = parse(task.created_at);
  let startMs = null;
  const events = Array.isArray(task.events) ? task.events : [];
  for (const e of events) {
    if (isWorkProgressEvent(e)) { startMs = parse(e && e.ts); break; }
  }
  if (startMs === null) startMs = parse(task.created_at);
  const replyIso = replyTimestamp(task);
  const replyMs = replyIso === null ? null : parse(replyIso);
  const endMs = isTerminal(task.state) ? parse(task.updated_at) : Date.now();
  const queueMs = askedMs !== null && startMs !== null ? Math.max(0, startMs - askedMs) : null;
  const workMs = startMs !== null && endMs !== null ? Math.max(0, endMs - startMs) : null;
  const totalMs = askedMs !== null && endMs !== null ? Math.max(0, endMs - askedMs) : null;
  return { askedMs, startMs, replyMs, endMs, queueMs, workMs, totalMs };
}

/**
 * The always-on timing line (2026-12-06 turn-timing):
 *   'Asked 9:04 pm · replied 9:06 pm · 2 min'
 *   + ' (N of it waiting to start)' only when the queue gap reached 60 s
 *   'Asked 9:04 pm · stopped after 2 min'   (cancelled)
 *   'Asked 9:04 pm · failed after 40s'      (failed)
 * Running turns render no line — their counting work block speaks. Both
 * stamps go through replyTimeLabel (one clock style on the line; a stamp
 * not from today carries its date, never a bare time that reads as today),
 * duration for the spans; '' when a needed stamp is missing.
 */
function turnTimingLabel(task, timing, nowMs) {
  if (!task || !timing || timing.askedMs === null) return '';
  const asked = replyTimeLabel(new Date(timing.askedMs).toISOString(), nowMs);
  if (!asked) return '';
  if (timing.replyMs !== null) {
    const replied = replyTimeLabel(new Date(timing.replyMs).toISOString(), nowMs);
    if (!replied || timing.totalMs === null) return '';
    let label = 'Asked ' + asked + ' · replied ' + replied + ' · ' + duration(timing.totalMs);
    if (timing.queueMs !== null && timing.queueMs >= 60000) {
      label += ' (' + duration(timing.queueMs) + ' of it waiting to start)';
    }
    return label;
  }
  if (task.state === 'cancelled' || task.state === 'failed') {
    if (timing.totalMs === null) return '';
    return 'Asked ' + asked + ' · ' + (task.state === 'cancelled' ? 'stopped' : 'failed')
      + ' after ' + duration(timing.totalMs);
  }
  return ''; // a live turn keeps what it has — no fourth line
}

/**
 * A part's arrival line (2026-12-06 turn-timing): when it landed and how far
 * into the turn that was — 'Shared 9:05 pm · 1 minute into the turn'; a part
 * published after the final answer reads '· N after the answer'. A part has
 * no work time of its own (the worker is continuous), so nothing here
 * invents a per-part duration. null when the stamps are missing.
 */
function partTimingLabel(part, timing) {
  if (!part || !timing || timing.askedMs === null) return null;
  const atMs = Date.parse(part.at);
  if (Number.isNaN(atMs)) return null;
  const stamp = timingStamp(atMs);
  if (!stamp) return null;
  const span = duration(Math.max(0, atMs - timing.askedMs));
  if (timing.replyMs !== null && atMs >= timing.replyMs) {
    return 'Shared ' + stamp + ' · ' + span + ' after the answer';
  }
  return 'Shared ' + stamp + ' · ' + span + ' into the turn';
}

/** The timing line's title: the exact seconds, for long-press/desktop hover
 *  (2026-12-06 turn-timing). '' when the ask stamp is missing. */
function turnTimingTitle(timing) {
  if (!timing || timing.askedMs === null) return '';
  const secs = (ms) => ms === null || ms === undefined
    ? '' : new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const parts = ['asked ' + secs(timing.askedMs)];
  if (timing.replyMs !== null && timing.replyMs !== undefined) parts.push('replied ' + secs(timing.replyMs));
  if (timing.queueMs !== null && timing.queueMs !== undefined) parts.push('queue ' + duration(timing.queueMs));
  if (timing.workMs !== null && timing.workMs !== undefined) parts.push('work ' + duration(timing.workMs));
  return parts.join(' · ');
}

/** The .turn-timing line node (2026-12-06 turn-timing): null unless the turn
 *  has a readout (answered, cancelled or failed). A real button — tapping it
 *  opens the timeline sheet (same suppressClickOnce contract as the other
 *  tap targets). */
function turnTimingLineNode(task, conv, timing) {
  const label = turnTimingLabel(task, timing, Date.now());
  if (!label) return null;
  return h('button', {
    class: 'meta turn-timing', type: 'button', 'aria-label': 'Turn timeline',
    title: turnTimingTitle(timing),
    onclick: () => {
      if (suppressClickOnce) { suppressClickOnce = false; return; }
      openTimingSheet(task, conv);
    },
  }, label);
}

/**
 * The timeline sheet's rows (2026-12-06 turn-timing slice 2), pure: null when
 * the turn has no parsable ask stamp — the sheet must not open on an empty
 * card. One row per phase the turn actually has, never a placeholder:
 * Asked, Queued (only at >= 60 s), Routed (only when a routed/rerouted
 * marker exists), Work started, one row per answer part in `at` order, and
 * Replied (Stopped / Failed on an unanswered terminal turn). Part rows always
 * carry their gap from the previous row; the other rows show a gap only once
 * it reaches 60 s. An unparsable part stamp omits that row alone.
 */
function timingSheetRows(task, timing) {
  if (!task || !timing || timing.askedMs === null) return null;
  const stamp = (ms) => timingStamp(ms);
  const gapSince = (t, prev) => (t - prev >= 60000 ? duration(t - prev) : null);
  const rows = [{ label: 'Asked', stamp: stamp(timing.askedMs), gap: null }];
  let prev = timing.askedMs;
  if (timing.queueMs !== null && timing.queueMs >= 60000) {
    rows.push({ label: 'Queued', stamp: duration(timing.queueMs), gap: null });
    prev = timing.startMs;
  }
  const routed = (Array.isArray(task.events) ? task.events : []).find((e) => e
    && (e.kind === 'task.routed' || e.kind === 'task.rerouted') && !Number.isNaN(Date.parse(e && e.ts)));
  if (routed) {
    const at = Date.parse(routed.ts);
    rows.push({ label: 'Routed', stamp: stamp(at), gap: gapSince(at, prev) });
    prev = at;
  }
  if (timing.startMs !== null) {
    rows.push({ label: 'Work started', stamp: stamp(timing.startMs), gap: gapSince(timing.startMs, prev) });
    prev = timing.startMs;
  }
  const parts = Array.isArray(task.answer_parts) ? task.answer_parts : [];
  for (const part of parts) {
    if (!part || typeof part.at !== 'string') continue;
    const at = Date.parse(part.at);
    if (Number.isNaN(at)) continue; // that row alone is omitted, the rest stay intact
    const short = partRowText(part);
    rows.push({ label: '· ' + (short || 'Shared'), stamp: stamp(at), gap: duration(Math.max(0, at - prev)) });
    prev = at;
  }
  const ended = timing.replyMs !== null ? timing.replyMs
    : (isTerminal(task.state) ? timing.endMs : null);
  if (ended !== null && ended !== undefined) {
    const label = timing.replyMs !== null ? 'Replied' : (task.state === 'cancelled' ? 'Stopped' : 'Failed');
    rows.push({ label, stamp: stamp(ended), gap: gapSince(ended, prev) });
  }
  return rows;
}

/**
 * Reason for a task's failure sentence: the newest `task.failed` event's
 * payload.reason, else that kind's fixed fallback string. Renders from the
 * task row + event payload, never from model-phrased text.
 */
function newestFailureReason(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev || ev.kind !== 'task.failed') continue;
    const p = ev.payload;
    const reason = p && typeof p === 'object' ? p.reason : undefined;
    return typeof reason === 'string' && reason ? reason : EVENT_FALLBACK['task.failed'];
  }
  return EVENT_FALLBACK['task.failed'];
}

// ---------------------------------------------------------------------------
// Chrome builders (E10)
// ---------------------------------------------------------------------------

function doSignOut() {
  clearSession();
  // The next sign-in may be a different account: drop everything account-scoped
  // that outlives a view (System feeds, cached Settings models, /me facts).
  systemFeeds.status = null; systemFeeds.attention = null; systemFeeds.activity = null;
  // Invalidate every in-flight feed request (a late response must not refill
  // the feeds) and free the busy flags for the next account's first poll.
  for (const k of Object.keys(systemFeedSeq)) { systemFeedSeq[k]++; systemFeedBusy[k] = false; }
  state.settingsModels = null;
  state.meInstanceLabel = null;
  // The next account must not inherit this one's scroll places or a stored reload place.
  if (typeof listPlaceCancel === 'function') {
    listPlaceCancel();
    listPlace.y.list = 0; listPlace.y.archive = 0; listPlace.y.settings = 0; listPlace.sub = null; listPlace.keepSettings = false; listPlace.convSeed = null;
    try { sessionStorage.removeItem(RELOAD_PLACE_KEY); } catch { /* storage blocked */ }
  }
  // Todos are server-side and tenant-scoped: drop the cache so the next
  // account's first poll refetches its own list. typeof-guarded so source-pin
  // sandboxes that slice this function without todoState stay green.
  if (typeof todoState === 'object' && todoState) { todoState.loaded = false; todoState.items = []; }
  if (typeof todoMigrationPromise !== 'undefined') todoMigrationPromise = null;
  showLogin('Signed out.');
}

function confirmSignOut() {
  if (window.confirm('Sign out?')) doSignOut();
}

/**
 * One-tap profile chip (2026-11-23): an always-visible top-bar pill that names
 * the profile in use and switches with one tap. Native app only — the Android
 * bridge must carry `openProfileSwitcher` AND this instance must sit behind a
 * gateway (`state.authOptions.gatewayUrl`); anywhere else it is null and the
 * bar is byte-identical to before. Every bridge method is feature-detected and
 * every call is wrapped: a throwing bridge leaves the page as it was.
 *
 * Tap, in order: two profiles ⇒ switch straight to the other
 * (`switchToNextProfile`); more than two ⇒ the native picker
 * (`openProfileSwitcher`); otherwise (one profile held) ⇒ `signIn()`, which
 * fetches the gateway directory so the other profiles are learned.
 */
function profileChip() {
  if (typeof window === 'undefined') return null;
  if (!nativeBridgeHas('openProfileSwitcher')) return null;
  if (!state.authOptions || !state.authOptions.gatewayUrl) return null;
  let label = '';
  try {
    if (nativeBridgeHas('currentProfileLabel')) label = String(nativeSyncValue(nativeBridgeCall('currentProfileLabel', []), 'vi:profile-label', '') || '').trim();
  } catch { /* fall through to the server's name for this instance */ }
  if (!label) label = String(state.meInstanceLabel || '').trim();
  if (!label) label = 'Profile';
  return h('button', {
    class: 'profile-chip' + (label === 'Work' ? ' profile-chip-work' : ''),
    type: 'button',
    'aria-label': 'Profile: ' + label + '. Tap to switch.',
    title: 'Switch profile',
    onclick: async () => {
      try {
        // Awaits the adapter reply: identical on the 2.0.4 sync path, and on
        // 2.0.5 the answer rides the ticket (bounded by the adapter's reply
        // timeout — a silent native side reads as count 0, a dead tap that
        // still falls through to signIn below).
        const count = Number(await nativeBridgeCall('profileCount', [])) || 0;
        // The native switch answers false when it declines (e.g. the current
        // profile is still unknown after a directory refresh): anything but
        // `true` is a dead tap, so fall through to the picker.
        if (nativeBridgeHas('switchToNextProfile') && count === 2 && (await nativeBridgeCall('switchToNextProfile', [])) === true) return;
        if (count > 1) nativeBridgeCall('openProfileSwitcher', []);
        else if (nativeBridgeHas('signIn')) nativeBridgeCall('signIn', []);
      } catch { /* a failed hand-off leaves the page up */ }
    },
  }, label);
}

function topNavActions(needsYouCount = 0, extraNodes = []) {
  const actions = [];
  if (extraNodes && extraNodes.length) {
    actions.push(...extraNodes);
  }
  const chip = profileChip();
  if (chip) actions.push(chip);
  if (needsYouCount > 0) {
    actions.push(h('span', { class: 'state state-you' }, needsYouCount === 1 ? '1 needs you' : needsYouCount + ' need you'));
  }
  const isSystem = state.view === 'system';
  const isKb = state.view === 'kb';
  actions.push(
    h('button', {
      class: 'topbar-btn' + (isKb ? ' active' : ''),
      type: 'button',
      'aria-label': 'Knowledge base',
      title: isKb ? 'Refresh knowledge base' : 'Knowledge base',
      onclick: () => {
        // Same idiom as the dashboard button: on the view it refreshes,
        // elsewhere it opens (vi-19787afc4b2e).
        if (state.view === 'kb') loadKb(true);
        else navigate('kb');
      },
    }, bookIcon(16, 'currentColor')),
    // The ONE System control (unified System surface, 2026-10-29): absorbs the
    // old Dashboard (gauge) and Settings (gear) topbar buttons — two adjacent
    // icons on a phone were the top-level button explosion. The badge counts
    // GET /system/attention rows: failures only, never healthy runs (the
    // can-fail property lives in deriveAttention, system-surface.ts). Tapping
    // opens the unified surface; on it, this button refreshes.
    h('button', {
      class: 'topbar-btn' + (isSystem ? ' active' : ''),
      type: 'button',
      'aria-label': (state.systemAttention || []).length > 0
        ? 'System — ' + (state.systemAttention || []).length + ' need attention'
        : 'System',
      title: 'System',
      onclick: () => {
        if (isSystem) refreshSystemStatus();
        else navigate('system');
      },
    },
      gaugeIcon(16, 'currentColor'),
      h('span', {
        class: 'sys-badge',
        id: 'system-badge',
        hidden: (state.systemAttention || []).length === 0,
      }, String(Math.min((state.systemAttention || []).length, 99)))),
    // Settings is reachable in one tap from the System surface (its third
    // section) — the topbar gear is absorbed by the System control above.

    h('button', {
      class: 'topbar-btn',
      type: 'button',
      'aria-label': 'Commands',
      title: 'Commands',
      onclick: openCommandsSheet,
    }, commandIcon(16, 'currentColor')),
    h('button', {
      class: 'topbar-btn',
      type: 'button',
      'aria-label': 'Sign out',
      title: 'Sign out',
      onclick: confirmSignOut,
    }, exitIcon(16, 'currentColor'))
  );
  return h('div', { class: 'topbar-actions' }, ...actions);
}

/**
 * The brand lockup (mic-glyph task, 2026-09-13): the app's mic mark in the
 * voice colour beside the name, so the logo alone says what the app does —
 * the caption that used to spell this out is gone. One glyph system: this is
 * the same micMark that prefixes every spoken turn, not a second design.
 */
function topBar(titleText, needsYouCount) {
  const searchBtn = h('button', {
    class: 'topbar-btn', type: 'button',
    'aria-label': 'Search conversations', title: 'Search conversations',
    onclick: () => {
      navigate('archive');
      // Focus the search input after the archive view renders.
      requestAnimationFrame(() => {
        document.getElementById('archive-search-input')?.focus();
      });
    },
  }, searchIcon(16, 'currentColor'));
  return h('div', { class: 'topbar' },
    h('div', { class: 'brand' },
      micMark(16, 'currentColor', 0, 'tone-accent'),
      h('span', { class: 'topbar-title' }, titleText)),
    topNavActions(needsYouCount, [searchBtn]));
}

function backBar(pageTitle, backLabel, onBack, rightSlot) {
  return h('div', { class: 'topbar' },
    h('div', { class: 'topbar-left' },
      h('button', {
        class: 'back icon-btn', type: 'button',
        'aria-label': backLabel ? 'Back to ' + backLabel : 'Back',
        title: backLabel ? 'Back to ' + backLabel : 'Back',
        onclick: onBack,
      }, chevron(20, 'currentColor', 'M15 18l-6-6 6-6', 'tone-dim')),
      pageTitle ? h('span', { class: 'topbar-title' }, pageTitle) : null,
    ),
    rightSlot || topNavActions(0));
}

/** Replaces the old `banner`: one .notice element, no error variant, no colour. */
function notice(text) {
  return h('div', { class: 'notice' }, text);
}

/* Global notices surface as toasts (vi-5d9565963888, 2026-09-28): the old
   inline notice slot sat at the top of each page — it pushed the content
   down and was invisible the moment the operator scrolled. The layer lives
   on document.body so a toast survives view rebuilds, floats above the
   scrolling page, auto-dismisses (longer for long triage text) and clears
   on tap. The per-view slots and clearNotice() stay: a few callers still
   fill a slot directly (persistent errors with a Retry button that a
   4-second toast cannot carry) and clear it on success. */
function showNotice(text) {
  let layer = document.getElementById('toast-layer');
  if (!layer) {
    layer = h('div', { id: 'toast-layer', class: 'toast-layer', role: 'status', 'aria-live': 'polite' });
    document.body.appendChild(layer);
  }
  while (layer.children.length >= 3) layer.firstElementChild.remove();
  const toast = h('div', { class: 'toast', onclick: () => toast.remove() }, text);
  layer.appendChild(toast);
  setTimeout(() => toast.remove(), text.length > 140 ? 8000 : 4000);
}

function clearNotice() {
  const id = state.view === 'conversation' ? 'conv-notice-slot'
    : state.view === 'triage' ? 'triage-notice-slot'
      : state.view === 'archive' ? 'archive-notice-slot'
        : state.view === 'kb' ? 'kb-notice-slot'
          : 'list-notice-slot';
  const slot = document.getElementById(id);
  if (slot) slot.replaceChildren();
}

// ---------------------------------------------------------------------------
// Client diagnostic log (vi-6b5433e7a73c): an on-device ring buffer of short
// fixed diagnostic phrases (network failures, 5xx answers, mic-start
// failures, download failures), uploaded to our own server on the next
// failure or next signed-in boot. NEVER call clientLog/clientLogFailure with
// transcript text, request text, recording data or file names — only the
// short phrases below plus structured fields: HTTP method, API path (query
// stripped), error NAME (never message), online flag, elapsed ms, and for
// uploads/attachments only counts, byte sizes, MIME types and file extension. Every localStorage touch is try/catch: private mode degrades every
// part to a no-op.
// ---------------------------------------------------------------------------

/** Ring cap — 200 entries of ≤300 chars stays well under the server's
 *  64 KB line budget. */
const CLIENT_LOG_MAX = 200;
const CLIENT_LOG_KEY = 'vi.clientLog';
/** The single 3 s debounce timer — one at a time, never stacked. */
let clientLogUploadTimer = null;

function clientLogRead() {
  try {
    const raw = localStorage.getItem(CLIENT_LOG_KEY);
    if (!raw) return { events: [], pending: false };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { events: [], pending: false };
    return {
      events: Array.isArray(parsed.events) ? parsed.events : [],
      pending: !!parsed.pending,
    };
  } catch { return { events: [], pending: false }; }
}

function clientLogWrite(env) {
  try { localStorage.setItem(CLIENT_LOG_KEY, JSON.stringify(env)); } catch { /* private mode */ }
}

/** Append one entry, trim to the LAST CLIENT_LOG_MAX, persist. */
function clientLog(msg, level) {
  const env = clientLogRead();
  env.events.push({ ts: new Date().toISOString(), level: level || 'error', msg: String(msg).slice(0, 300) });
  if (env.events.length > CLIENT_LOG_MAX) env.events = env.events.slice(-CLIENT_LOG_MAX);
  clientLogWrite(env);
}

/**
 * The one funnel every instrumented failure goes through: store the entry,
 * mark the envelope pending, and schedule the debounced upload (3 s,
 * single-flight — a second failure inside the window never stacks a second
 * timer).
 */
function clientLogFailure(msg, level) {
  clientLog(msg, level);
  const env = clientLogRead();
  if (!env.pending) {
    env.pending = true;
    clientLogWrite(env);
  }
  if (clientLogUploadTimer !== null) return;
  clientLogUploadTimer = setTimeout(() => {
    clientLogUploadTimer = null;
    clientLogUpload();
  }, 3000);
}

/**
 * The raw upload — deliberately NOT the api() helper (no toasts, no
 * session-expiry redirect, no recursion through the instrumented path).
 * Entirely silent: every failure is swallowed; on 2xx the events + pending
 * flag clear, on failure everything stays (the next boot or next failure
 * retries). No token keeps pending for a signed-in boot.
 */
async function clientLogUpload(keepalive) {
  const env = clientLogRead();
  if (!env.pending || env.events.length === 0) return false;
  const token = getToken();
  if (!token) return false; // keep pending — a signed-in boot retries
  // A keepalive fetch is capped at 64 KB of body: send only the newest 100
  // events then (≤300 chars each) and keep the older ones for the next upload.
  let sent = keepalive ? env.events.slice(-100) : env.events;
  // …and perf events are bigger than breadcrumbs: shed the oldest until the
  // body is safely under the cap (40000 chars keepalive, 56000 otherwise).
  const sendCap = keepalive ? 40000 : 56000;
  while (sent.length > 1 && JSON.stringify(sent).length > sendCap) sent = sent.slice(1);
  try {
    const res = await fetch(API + '/client-logs', {
      method: 'POST',
      keepalive: true,
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: sent,
        context: {
          ua: String(navigator.userAgent).slice(0, 300),
          shell: SHELL_VERSION,
          wrapper: /VoiceInboxApp\//.test(navigator.userAgent),
        },
      }),
    });
    if (!res.ok) return false;
    const rest = sent === env.events ? [] : env.events.slice(0, env.events.length - sent.length);
    clientLogWrite({ events: rest, pending: rest.length > 0 });
    return true;
  } catch { return false; /* silent — kept for the next boot or next failure */ }
}

/** Page-hide hook: push any pending entries out now (fire-and-forget; the
 *  keepalive fetch survives the page going away). */
function clientLogFlush() {
  if (!clientLogRead().pending) return;
  clientLogUpload(true);
}

/** Operator-triggered upload (Commands sheet). Marks the envelope pending
 *  even when only info breadcrumbs exist; true only when the server took it. */
async function clientLogSendNow() {
  clientPerfSnapshot('manual'); // the freshest window rides along
  if (clientLogRead().events.length === 0) clientLog('manual diagnostics send', 'info');
  const env = clientLogRead();
  if (!env.pending) { env.pending = true; clientLogWrite(env); }
  return clientLogUpload();
}

/** boot()'s hook, after a successful api('/me'): retry a pending upload
 *  once. Signed-out boots never reach it — pending survives for the next
 *  signed-in one. */
function clientLogBootUpload() {
  if (!clientLogRead().pending) return;
  clientLogUpload();
}

// ---------------------------------------------------------------------------
// Client performance telemetry: the phone's own timings (request phases,
// long tasks, slow taps, render times) ride the diagnostic ring above as
// level 'perf' events — one pipeline, no second endpoint. Counts and
// milliseconds only; element tag/class names, never text, titles or ids.
// Every piece degrades to a silent no-op (no PerformanceObserver, private
// mode, test sandboxes) and can never throw into the app.
// ---------------------------------------------------------------------------

const PERF_MSG_MAX = 1900;                 // server keeps 2000 chars per event
const PERF_RING_BYTES = 56 * 1024;         // the server's line budget is 64 KB
const PERF_UPLOAD_KEY = 'vi.clientPerfLastUpload';
const PERF_UPLOAD_GAP_MS = 20 * 60 * 1000; // ≤3 perf uploads/h of the shared 6/h
let perfAcc = null;
let perfOpen = null;                       // {v, t0}: a view open awaiting its first render
let perfNavDone = false;
let perfBootList = null;                   // ms from navigation start to the first list render
let perfBootSent = false;

function perfNow() { try { return performance.now(); } catch { return Date.now(); } }
function perfTry(f) { try { return f(); } catch { return undefined; } }

function perfReset(t0) {
  perfAcc = {
    t0: t0 || 0, keys: {}, nk: 0, req: 0, slow: [], lt: { n: 0, sum: 0, max: 0 },
    ev: { n: 0, top: [] }, rend: {}, opens: [], pollTicks: 0, pollSkipped: 0, colo: {}, cn: 0,
  };
}
perfReset(0);

/** '/api/v1/conversations/vi-…?x' -> '/conversations/:id' (ids and long tokens never leave the phone). */
function perfKey(url) {
  let p = String(url).split('#')[0].split('?')[0];
  const i = p.indexOf('/api/v1');
  if (i >= 0) p = p.slice(i + 7);
  p = p.replace(/\/vi-[0-9a-f]{12}(?=\/|$)/g, '/:id').replace(/\/[a-z]{1,3}-[0-9a-f]{12}(?=\/|$)/g, '/:id').replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, '/:tok');
  return p.slice(0, 60) || '/';
}

function perfPush(arr, v) { if (arr.length >= 40) arr.shift(); arr.push(v); }

function perfRec(key) {
  const a = perfAcc;
  if (!a.keys[key] && a.nk >= 60) key = '/other'; // a flood of distinct paths stays bounded
  if (!a.keys[key]) {
    a.keys[key] = { n: 0, tot: 0, d: [], tt: [], dl: [], wt: [], kb: [], dk: [], nc: 0, nd: 0, jn: 0, jsum: 0, jmax: 0 };
    a.nk++;
  }
  return a.keys[key];
}

function perfOnResource(e) {
  if (String(e.name).indexOf('/api/v1/') === -1) return;
  const a = perfAcc, key = perfKey(e.name), r = perfRec(key);
  const dur = e.duration || 0;
  let ttfb = 0, dl = 0;
  a.req++; r.n++; r.tot += dur; perfPush(r.d, dur);
  if (e.requestStart === 0) r.nd++; // cross-origin without Timing-Allow-Origin: phases are blank
  else {
    ttfb = e.responseStart - e.requestStart; dl = e.responseEnd - e.responseStart;
    perfPush(r.tt, ttfb); perfPush(r.dl, dl); perfPush(r.wt, e.requestStart - e.startTime);
  }
  if (e.connectEnd - e.connectStart > 0) r.nc++;
  perfPush(r.dk, (e.decodedBodySize || 0) / 1024);
  const kb = (e.transferSize || e.encodedBodySize || 0) / 1024;
  perfPush(r.kb, kb);
  a.slow.push({ p: key, ms: Math.round(dur), ttfb: Math.round(ttfb), dl: Math.round(dl), kb: Math.round(kb),
    at: Math.max(0, Math.round((e.startTime - a.t0) / 1000)) });
  a.slow.sort((x, y) => y.ms - x.ms);
  if (a.slow.length > 3) a.slow.length = 3;
}

function perfOnEvent(e) {
  const a = perfAcc;
  a.ev.n++;
  const t = e.target;
  let tg = '';
  if (t && t.tagName) {
    const cls = String(typeof t.className === 'string' ? t.className : '').trim().split(/\s+/)[0];
    tg = (String(t.tagName).toLowerCase() + (cls ? '.' + cls : '')).slice(0, 40);
  }
  a.ev.top.push({ t: String(e.name).slice(0, 20), ms: Math.round(e.duration || 0),
    delay: Math.round((e.processingStart || 0) - (e.startTime || 0)), tg });
  a.ev.top.sort((x, y) => y.ms - x.ms);
  if (a.ev.top.length > 5) a.ev.top.length = 5;
}

function perfObserve(type, opts, fn) {
  try {
    if (typeof PerformanceObserver === 'undefined') return;
    const po = new PerformanceObserver((list) => {
      try { list.getEntries().forEach((e) => { try { fn(e); } catch { /* never */ } }); } catch { /* never */ }
    });
    po.observe(Object.assign({ type }, opts));
  } catch { /* entry type unsupported on this WebView */ }
}

/** api()'s hook: JSON body read+parse time, folded into the same per-path record. */
function perfJson(path, ms) {
  try {
    const r = perfRec(perfKey(API + path));
    r.jn++; r.jsum += ms; if (ms > r.jmax) r.jmax = ms;
  } catch { /* never */ }
}

/** api()'s hook: which Cloudflare data-centre answered (cf-ray ends in its code). */
function perfNoteResponse(res) {
  try {
    const ray = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('cf-ray') : null;
    const colo = String(ray || '').split('-').pop();
    if (/^[A-Z]{3,4}$/.test(colo)) perfAcc.colo[colo] = (perfAcc.colo[colo] || 0) + 1;
    else perfAcc.cn++;
  } catch { /* never */ }
}

function perfRender(kind, ms, tasks) {
  try {
    const r = perfAcc.rend[kind] || (perfAcc.rend[kind] = { n: 0, sum: 0, max: 0 });
    r.n++; r.sum += ms; if (ms > r.max) r.max = ms;
    if (kind === 'conv' && tasks !== undefined) r.tasks = tasks;
    if (r.n === 1 || ms > 50) r.nodes = document.getElementsByTagName('*').length;
    if (kind === 'list' && perfBootList === null) perfBootList = Math.round(perfNow());
  } catch { /* never */ }
}

/** After a render: record its cost, and the view-open latency if one is pending for this view. */
function perfAfterRender(kind, t0, count) {
  try {
    const now = perfNow();
    perfRender(kind, now - t0, count);
    if (perfOpen && now - perfOpen.t0 > 15000) perfOpen = null; // a stale pending open records nothing
    if (perfOpen && perfOpen.v === kind) {
      if (perfAcc.opens.length >= 5) perfAcc.opens.shift();
      perfAcc.opens.push({ v: kind, ms: Math.round(now - perfOpen.t0), tasks: count });
      perfOpen = null;
    }
  } catch { /* never */ }
}

function perfPct(arr, q) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((x, y) => x - y);
  return s[Math.max(0, Math.ceil(q * s.length) - 1)];
}

function perfSummary(r) {
  const o = {
    n: r.n, p50: Math.round(perfPct(r.d, 0.5)), p95: Math.round(perfPct(r.d, 0.95)),
    max: Math.round(Math.max(0, ...r.d)), ttfb50: Math.round(perfPct(r.tt, 0.5)),
    dl50: Math.round(perfPct(r.dl, 0.5)), wait50: Math.round(perfPct(r.wt, 0.5)),
    kb50: Math.round(perfPct(r.kb, 0.5)), dkb50: Math.round(perfPct(r.dk, 0.5)), nc: r.nc, nd: r.nd,
  };
  if (r.jn) { o.jmax = Math.round(r.jmax); o.javg = Math.round(r.jsum / r.jn); }
  return o;
}

function perfContext(now) {
  const c = {};
  const n = perfTry(() => navigator.connection);
  if (n) c.net = { et: n.effectiveType, rtt: n.rtt, dl: n.downlink, sd: n.saveData };
  c.mem = perfTry(() => navigator.deviceMemory);
  c.cpu = perfTry(() => navigator.hardwareConcurrency);
  c.scr = perfTry(() => window.innerWidth + 'x' + window.innerHeight + '@' + window.devicePixelRatio);
  c.heap = perfTry(() => Math.round(performance.memory.usedJSHeapSize / 1048576));
  c.vis = perfTry(() => document.visibilityState);
  c.on = perfTry(() => navigator.onLine);
  c.up = Math.round(now / 1000);
  return c;
}

/** Builds one 'perf' event from the window so far, appends it to the ring, starts a new window. */
function clientPerfSnapshot(reason) {
  try {
    const a = perfAcc;
    if (!a.req && !a.lt.n && !a.ev.n && reason !== 'manual') return false;
    const now = perfNow();
    const o = Object.assign({ v: 1, w: Math.round((now - a.t0) / 1000), why: reason }, perfContext(now));
    o.req = {};
    Object.keys(a.keys).sort((x, y) => a.keys[y].tot - a.keys[x].tot).slice(0, 8)
      .forEach((k) => { o.req[k] = perfSummary(a.keys[k]); });
    if (a.slow.length) o.slow = a.slow;
    o.lt = { n: a.lt.n, sum: Math.round(a.lt.sum), max: Math.round(a.lt.max) };
    o.ev = { n: a.ev.n, top: a.ev.top };
    o.rend = {};
    Object.keys(a.rend).forEach((k) => {
      const r = a.rend[k];
      o.rend[k] = { n: r.n, sum: Math.round(r.sum), max: Math.round(r.max), tasks: r.tasks, nodes: r.nodes };
    });
    if (a.opens.length) o.open = a.opens;
    o.poll = { t: a.pollTicks, s: a.pollSkipped };
    const colos = Object.keys(a.colo).sort((x, y) => a.colo[y] - a.colo[x]).slice(0, 3);
    if (colos.length) { o.colo = {}; colos.forEach((k) => { o.colo[k] = a.colo[k]; }); }
    if (a.cn) o.cn = a.cn;
    if (!perfNavDone) {
      perfNavDone = true;
      const nav = perfTry(() => performance.getEntriesByType('navigation')[0]);
      if (nav) o.nav = { type: nav.type, ttfb: Math.round(nav.responseStart), dcl: Math.round(nav.domContentLoadedEventEnd),
        load: Math.round(nav.loadEventEnd), tsize: nav.transferSize };
      const fcp = perfTry(() => performance.getEntriesByName('first-contentful-paint')[0]);
      if (fcp) o.fcp = Math.round(fcp.startTime);
      o.sw = perfTry(() => (navigator.serviceWorker && navigator.serviceWorker.controller ? 1 : 0));
    }
    if (perfBootList !== null && !perfBootSent) { o.bootList = perfBootList; perfBootSent = true; }
    const keepKeys = (n) => { const q = {}; Object.keys(o.req).slice(0, n).forEach((k) => { q[k] = o.req[k]; }); o.req = q; };
    const trims = [() => { delete o.slow; }, () => keepKeys(5), () => keepKeys(3), () => { o.ev.top = []; }];
    let msg = 'perf ' + JSON.stringify(o);
    for (let i = 0; i < trims.length && msg.length > PERF_MSG_MAX; i++) { trims[i](); msg = 'perf ' + JSON.stringify(o); }
    clientLogPerfAppend(msg);
    perfReset(now);
    return true;
  } catch { return false; }
}

/** Append without the 300-event cap (that lives in clientLog()); hold the ring to
 *  PERF_RING_BYTES, shedding the oldest perf event first, then the oldest other one.
 *  Never touches env.pending — a quiet window must not trigger an upload by itself. */
function clientLogPerfAppend(msg) {
  const env = clientLogRead();
  env.events.push({ ts: new Date().toISOString(), level: 'perf', msg });
  while (env.events.length > 1 && JSON.stringify(env).length > PERF_RING_BYTES) {
    let i = env.events.findIndex((e, j) => j < env.events.length - 1 && e && e.level === 'perf');
    if (i === -1) i = 0;
    env.events.splice(i, 1);
  }
  clientLogWrite(env);
}

/** Upload (at most once per 20 min) when the ring holds perf data. True when one was started. */
function clientPerfMaybeUpload(keepalive) {
  try {
    let last = 0;
    try { last = Number(localStorage.getItem(PERF_UPLOAD_KEY)) || 0; } catch { return false; }
    if (Date.now() - last < PERF_UPLOAD_GAP_MS) return false;
    const env = clientLogRead();
    if (!env.events.some((e) => e && e.level === 'perf')) return false;
    env.pending = true;
    clientLogWrite(env);
    try { localStorage.setItem(PERF_UPLOAD_KEY, String(Date.now())); } catch { /* private mode */ }
    clientLogUpload(keepalive).catch(() => {});
    return true;
  } catch { return false; }
}

/** boot()'s first call: observers + the 5-minute snapshot clock. */
function clientPerfInit() {
  try {
    perfReset(0); // the first window covers the whole page life (resource entries are buffered)
    perfObserve('resource', { buffered: true }, perfOnResource);
    perfObserve('longtask', {}, (e) => {
      const lt = perfAcc.lt, d = e.duration || 0;
      lt.n++; lt.sum += d; if (d > lt.max) lt.max = d;
    });
    perfObserve('event', { durationThreshold: 100 }, perfOnEvent);
    setInterval(() => { try { if (!document.hidden) clientPerfSnapshot('window'); } catch { /* never */ } }, 300000);
  } catch { /* never */ }
}

function emptyBlock(title, hint) {
  return h('div', { class: 'empty' },
    h('p', { class: 'title' }, title),
    h('p', { class: 'empty-hint' }, hint));
}

// ---------------------------------------------------------------------------
// List view (E11)
// ---------------------------------------------------------------------------

/**
 * "Not placed yet": a single-message conversation that has not been routed. A
 * routing decision may still MOVE it into an existing conversation, so it is
 * not an answer and does not belong on the answer sheet. transcribe_failed
 * joins them because it is the same shape of unfinished business and carries
 * the retype affordance.
 */
function isUnplaced(conv) {
  return conv.task_count === 1 &&
    (conv.state === 'received' || conv.state === 'transcribing' || conv.state === 'transcribe_failed');
}

function conversationRow(conv) {
  const tone = statusToneClass(conv.status);
  const muted = tone === 'status-muted';
  const toneClass = muted ? 'tone-faint' : 'tone-dim';
  const waitingBit = queuedCountLabel(conv.queued_count) ? h('span', { class: 'waiting-count' }, queuedCountLabel(conv.queued_count)) : null;
  const phase = conv.status === 'running' ? phaseFromStep(conv.latest_step) : null;
  const spine = spineClass(conv.status);

  // UI redesign phase 1 (WP2): the row reads top-down — title (source glyph
  // inline), summary, then ONE meta line (age · message count · status word).
  // The status word is demoted out of the right edge (the spine carries the
  // pre-attentive state) and the per-meta-item icons are dropped: they
  // repeated on every row and named nothing. WP-8's one-chip-per-distinct-age
  // rule carries over — an updated stamp that reads the same as created adds
  // noise, not information ('9d 9d' → '9d').
  const createdAge = compactAge(conv.created_at);
  const updatedAge = compactAge(conv.updated_at);
  const metaLine = h('div', { class: 'row-meta' },
    // Pinned conversations (2026-11-30): a small pin mark leads the meta line
    // of a pinned row, wherever the row renders (Recent or Older).
    conv.pinned_at ? h('span', { class: 'row-pin', role: 'img', 'aria-label': 'Pinned', title: 'Pinned' }, notesGlyph('pin', 12)) : null,
    h('span', { class: 'time-chip', title: 'Created ' + relativeTime(conv.created_at) }, createdAge),
    updatedAge !== createdAge
      ? h('span', { class: 'time-chip', title: 'Last updated ' + relativeTime(conv.updated_at) }, updatedAge)
      : null,
    conv.task_count > 1 ? h('span', {}, conv.task_count + ' messages') : null,
    waitingBit,
    // Async-work visibility (2026-10-28, SPEC §4.3): one quiet chip saying the
    // conversation's live work is happening OUTSIDE it — a generic "Running"
    // does not. Legibility only: the band, the status word and the phase word
    // already carry "not finished" and "what it is doing", and the server's
    // rank already places `running` above `ready`, so no new live group and no
    // sort lift. Sits beside the status word, inside the existing meta line.
    conv.orchestration_active ? h('span', { class: 'orchestration-chip' }, ORCHESTRATION_TURN_LABEL) : null,
    h('span', { class: 'state ' + tone }, threadStatusWord(conv),
      phase ? h('span', { class: 'state-phase' }, phase) : null),
    statusDetailText(conv.status_detail) ? h('span', { class: 'state-detail' }, statusDetailText(conv.status_detail)) : null);

  // WP-8 row density: title + chip + ONE clamped summary line + meta. The
  // worker-set next_action lives in the conversation detail now — on the row
  // it only renders when it IS the pending ask, so a stale instruction can
  // never pose as the thing to do.
  const lines = conversationLines(conv);
  const body = [h('div', { class: 'row-said' }, sourceMark(conv, 14, 'currentColor', 3, toneClass),
                  h('div', { class: 'row-title clamp2' }, lines.title))];
  if (lines.recap) body.push(h('p', { class: 'answer clamp1 row-answer' + (muted ? ' quiet' : '') }, lines.recap));
  const latest = conv.recap && conv.result_summary
    ? firstSentence(stripInternalLogLines(conv.result_summary)) : '';
  if (latest && !String(lines.recap).includes(latest)) {
    body.push(h('p', { class: 'answer clamp1 row-answer row-latest' + (muted ? ' quiet' : '') }, 'Latest: ' + latest));
  }
  if (conv.pending_input_count > 0) body.push(h('p', { class: 'row-next row-next-you' }, 'Needs your answer'));
  body.push(metaLine);

  // The ellipsis is a SIBLING of the row button inside a .row-wrap div —
  // a <button> inside a <button> is invalid HTML and the parser breaks it out.
  // In multi-select mode (2026-09-18) the WHOLE row toggles selection on
  // tap — the checkbox is gone, the row button carries aria-pressed instead.
  const selecting = state.selected !== null;
  const rowButton = h('button', {
    class: 'row' + spine + (isSplitViewport() && conv.conversation_id === state.conversationId ? ' row-current' : ''),
    type: 'button',
    'aria-current': isSplitViewport() && conv.conversation_id === state.conversationId ? 'true' : null,
    'data-conversation-id': isSplitViewport() ? conv.conversation_id : null,
    'aria-pressed': selecting ? String(state.selected.has(conv.conversation_id)) : null,
    onclick: () => {
      if (suppressClickOnce) { suppressClickOnce = false; return; }
      if (state.selected !== null) {
        if (state.selected.has(conv.conversation_id)) state.selected.delete(conv.conversation_id);
        else state.selected.add(conv.conversation_id);
        renderListBody();
        return;
      }
      // Clicking the OPEN conversation again closes it (operator 2026-11-06): the
      // split hides the back bar and the open conversation's footer can only reply
      // into it — without this toggle there is no way back to a NEW conversation
      // short of refreshing. renderView('list') restores the empty detail pane with
      // its new-conversation mic; the list pane itself never moved.
      if (isSplitViewport() && String(conv.conversation_id) === String(state.conversationId)) {
        renderView('list');
        return;
      }
      navigate('conversation', conv.conversation_id);
    },
  }, ...body);
  wireFeedbackGestures(rowButton, () => {
    if (state.selected !== null) return;
    openRowActionsSheet(conv);
  });
  const ellipsis = h('button', {
    class: 'row-feedback-btn', type: 'button',
    'aria-label': 'Give feedback on this', title: 'Give feedback on this',
    onclick: () => openRowActionsSheet(conv),
  }, flagIcon(18, 'currentColor'));
  const failedHere = conv.status === 'failed' && state.view === 'list';
  const wrapClass = 'row-wrap' + (conv.status === 'ready' ? ' row-ready' : '') + (failedHere ? ' row-failed' : '') +
    (selecting && state.selected.has(conv.conversation_id) ? ' row-selected' : '');
  return h('div', { class: wrapClass }, rowButton, ellipsis,
    failedHere && !selecting ? failedRowActions(conv) : null);
}

/**
 * A quiet disclosure row on the archive surface: the archive's Load-more.
 * Same quiet vocabulary as the tiered answer's "Show full
 * answer" toggle — a pill on the raised surface, never a full
 * conversation row.
 */
function listDisclosureRow(text, ariaLabel, onclick) {
  return h('button', {
    class: 'act act-quiet list-disclosure', type: 'button',
    'aria-label': ariaLabel, title: ariaLabel,
    onclick,
  }, text);
}

/** The notification banner's per-device dismissal store (UI redesign phase 1,
 *  WP3): '1' once the operator dismissed the "Enable browser notifications"
 *  strip. Same try/catch idiom as every other vi.* key — private mode never
 *  throws into render. */
const LS_NOTIF_BANNER = 'vi.notify_banner_dismissed';
function notifBannerDismissed() {
  try { return localStorage.getItem(LS_NOTIF_BANNER) === '1'; } catch { return false; }
}
function dismissNotifBanner() {
  try { localStorage.setItem(LS_NOTIF_BANNER, '1'); } catch { /* private mode */ }
}

function maybeRenderNotifBanner() {
  const slot = document.getElementById('list-notif-slot');
  if (!slot) return;
  if (notifBannerDismissed()) return;
  if (notifSupported && Notification.permission === 'default') {
    if (document.getElementById('notif-enable')) return;
    const btn = h('button', {
      id: 'notif-enable',
      class: 'linkish notif-banner-btn',
      type: 'button',
      'aria-label': 'Enable notifications',
      title: 'Enable notifications',
      onclick: () => {
        Notification.requestPermission().then((perm) => {
          // Contract 8 (WP-08, closed by RECHECK-1): web push subscribes ONLY
          // when /auth/options affirmatively answered via 'direct' — the
          // banner on a relay or unknown origin grants the permission only
          // (a later boot on a direct origin subscribes through boot's own
          // affirmative-via gate).
          if (perm === 'granted' && state.authOptions.via === 'direct') subscribeWebPush();
        }).finally(() => {
          document.getElementById('notif-enable')?.remove();
        });
      },
    }, 'Enable browser notifications for answer alerts');
    const dismiss = h('button', {
      class: 'notif-banner-dismiss', type: 'button',
      'aria-label': 'Dismiss notification setup', title: 'Dismiss',
      onclick: () => {
        dismissNotifBanner();
        document.getElementById('notif-banner')?.remove();
      },
    }, '×');
    slot.replaceChildren(h('div', { class: 'notif-banner', id: 'notif-banner' }, btn, dismiss));
  }
}

function showList() {
  state.view = 'list';
  state.conversationId = null;
  state.conversation = null;
  state.signature = '';
  state.listSignature = '';
  if (isSplitViewport()) {
    const existing = document.getElementById('split-list');
    if (existing) {
      document.getElementById('split-detail').replaceChildren(splitDetailEmpty());
      markSelectedRow();
    } else {
      buildSplitShell();
    }
  } else {
    viewRoot().replaceChildren(listViewContent());
    if (typeof listPlaceArm === 'function') listPlaceArm('list');
  }
  maybeRenderNotifBanner();
  refreshConversations();
  startPolling();
  if (typeof fetchTodos === 'function' && !todoState.loaded) {
    fetchTodos().then((ok) => {
      if (ok && typeof migrateLocalTodos === 'function') {
        if (!todoMigrationPromise) {
          todoMigrationPromise = migrateLocalTodos().finally(() => { todoMigrationPromise = null; });
        }
        return todoMigrationPromise;
      }
    }).catch(() => {});
  }
  if (state.offline) showNotice('You appear to be offline — showing the last known state.');
  focusViewHeading();
}

function renderListBody() {
  const topbarSlot = document.getElementById('list-topbar-slot');
  const rows = document.getElementById('list-rows');
  if (!rows) return;

  const needsYouCount = state.conversations.filter((c) => c.status === 'needs_you').length;
  if (topbarSlot) topbarSlot.replaceChildren(topBar('Voice Inbox', needsYouCount));

  const blocks = [viewSwitch('recent')];
  if (state.conversations.length === 0) {
    // Nothing to select — a live selection here would strand with no bar
    // (the hoisted bar renders below this branch only), so the mode ends.
    state.selected = null;
    blocks.push(state.total > 0
      ? emptyBlock('Nothing recent.', 'Older conversations are one tap away.')
      : emptyBlock(
        'Nothing yet.',
        'Tap the circle below and speak, or tap the keyboard icon to type. Your assistant works on it and sends the answer back here.'));
    rows.replaceChildren(...blocks);
    return;
  }

  // Two header-free bands split by a gap (thread lifecycle, 2026-09-17): live
  // (Recorded/Transcribing/Routed, Needs You, Ready, Failed, Running), then
  // history (Viewed, Concluded, Cancelled). The server already sorted by
  // status rank, then newest update.
  // Pinned conversations (2026-11-30, schema v29): a pinned row leaves its
  // band and heads the list in its own small group, newest pin first (ties
  // by id, descending). The server sends every pinned thread whatever its
  // band, so an old pinned thread still has a home here. Unpinned rows keep
  // the bands below exactly. No new collaborator (the list sandboxes pin it).
  const pinned = state.conversations.filter((c) => c.pinned_at).sort((a, b) => (a.pinned_at === b.pinned_at
    ? (a.conversation_id > b.conversation_id ? -1 : 1)
    : (a.pinned_at > b.pinned_at ? -1 : 1)));
  const unpinned = state.conversations.filter((c) => !c.pinned_at);
  const live = unpinned.filter((c) => c.band === 'live');
  const history = unpinned.filter((c) => c.band === 'history');
  const failedIds = live.filter((c) => c.status === 'failed').map((c) => c.conversation_id);
  const readyRows = live.filter((c) => c.status === 'ready');
  const visibleIds = state.conversations.map((c) => c.conversation_id);
  const selecting = state.selected !== null;
  if (selecting) {
    for (const id of [...state.selected]) if (!visibleIds.includes(id)) state.selected.delete(id);
    // The selection bar (vi-19c1b3e037c7, 2026-10-18): in selection mode ONE
    // bar heads the whole body — mail-inbox style, its actions follow the
    // selection wherever the chosen rows sit (live band, history band, or an
    // otherwise-empty recent list).
    blocks.push(bulkBar(state.conversations));
  }
  if (pinned.length) {
    blocks.push(h('div', { class: 'rows-group list-band list-band-pinned', role: 'group', 'aria-label': 'Pinned' },
      h('p', { class: 'list-group-label', 'aria-hidden': 'true' }, 'Pinned'),
      ...pinned.map(conversationRow)));
  }
  if (live.length) {
    // Ready + Viewed form their own group (operator, vi-116ff0833139,
    // 2026-10-21): a seen answer stays in the Ready section for its hour and
    // never reads as part of the Running rows above or the parked Waiting rows
    // below. The server's rank order already puts them contiguous; this splits
    // the live band into contiguous runs, one rows-group per run.
    const liveGroups = [];
    let liveRows = null;
    let liveRowsKind = null;
    let failedBarPlaced = false;
    let readyBarPlaced = false;
    for (const c of live) {
      const kind = c.status === 'ready' || c.status === 'viewed' ? 'ready' : 'other';
      if (liveRows === null || kind !== liveRowsKind) {
        liveRows = [];
        liveRowsKind = kind;
        liveGroups.push({ kind, rows: liveRows });
      }
      // The two in-band bulk bars (failed, ready) belong to the plain list —
      // selection mode replaces both with the one bar above.
      if (!selecting) {
        if (c.status === 'failed' && !failedBarPlaced && failedIds.length >= 2) {
          liveRows.push(bulkBar(failedIds));
          failedBarPlaced = true;
        }
        // The ready bulk bar (vi-4b1dc98517b9; re-read vi-19c1b3e037c7,
        // 2026-10-18): same idiom as the failed bar — one slim bar above the
        // first Ready row from two rows up. Its Select enters selection mode
        // with the Ready rows prechosen — the mail-inbox gesture the operator
        // asked for: select threads, then mark the chosen ones read.
        if (c.status === 'ready' && !readyBarPlaced && readyRows.length >= 2) {
          liveRows.push(readyBulkBar(readyRows));
          readyBarPlaced = true;
        }
      }
      liveRows.push(conversationRow(c));
    }
    for (const g of liveGroups) {
      blocks.push(h('div', {
        class: 'rows-group list-band', role: 'group',
        'aria-label': g.kind === 'ready' ? 'Ready and viewed' : 'Needs attention or in progress',
      }, ...g.rows));
    }
  }
  if (history.length) {
    blocks.push(h('div', { class: 'rows-group list-band list-band-history', role: 'group', 'aria-label': 'Recently finished' },
      ...history.map(conversationRow)));
  }
  rows.replaceChildren(...blocks);
}

/** The list's one segmented control (thread lifecycle, 2026-09-17): Recent
 *  (the live and history bands) | Older conversations (the whole-tenant
 *  archive with search). */
function viewSwitch(active) {
  const button = (key, label, onclick) => h('button', {
    class: 'view-switch-btn', type: 'button',
    'aria-pressed': active === key ? 'true' : 'false',
    onclick: active === key ? null : onclick,
  }, label);
  return h('div', { class: 'view-switch', role: 'group', 'aria-label': 'Which conversations' },
    button('recent', 'Recent', () => history.back()),
    button('older', 'Older conversations', () => navigate('archive')));
}

/** The list's bulk bar. Not selecting: the slim in-band headers — above the
 *  Failed rows (two or more) Retry all, Cancel all and Select, and above the
 *  Ready rows the ready bar's own Select. Selecting (`state.selected` on —
 *  entered from a row's long-press "Select" or either bar's Select): any-row
 *  multi-select, and the intersection of what the selection supports — Mark
 *  as read when any chosen row carries an unviewed answer (`unreadAnswer`),
 *  Retry only when EVERY chosen row is failed, Cancel when any chosen row can
 *  still be cancelled — plus Done. Rows may be passed as conversation ids
 *  (strings) or row objects. */
function bulkBar(rows) {
  const selecting = state.selected !== null;
  const key = (r) => (typeof r === 'string' ? r : r.conversation_id);
  const chosen = selecting ? [...state.selected] : rows.map(key);
  const chosenRows = selecting ? rows.filter((r) => chosen.includes(key(r))) : rows;
  const allFailed = chosenRows.length > 0 && chosenRows.every((r) => key(r) !== null && r.status === 'failed');
  const anyCancellable = chosenRows.some((r) => !TERMINAL_STATUSES.includes(r.status));
  const anyUnread = chosenRows.some(unreadAnswer);
  const act = (label, onclick, disabled) => h('button', {
    class: 'act act-quiet', type: 'button', disabled: disabled ? true : null, onclick,
  }, label);
  const children = [h('span', { class: 'failed-bar-count' },
    selecting ? chosen.length + ' selected' : chosen.length + ' failed')];
  if (selecting) {
    // Mark as read is built directly (not through act): its click disables
    // the button while the posts fly, the ready bar's old in-flight feedback.
    const markBtn = h('button', {
      class: 'act act-quiet', type: 'button', disabled: anyUnread ? null : true,
      onclick: () => markConversationsRead(chosenRows, markBtn),
    }, 'Mark as read');
    children.push(
      markBtn,
      act('Retry selected', () => retryConversations(chosen), !allFailed),
      act('Cancel selected', () => openCancelThreadsSheet(chosen), !anyCancellable),
      act('Done', () => { state.selected = null; renderListBody(); }));
  } else {
    children.push(
      act('Retry all', () => retryConversations(chosen)),
      act('Cancel all', () => openCancelThreadsSheet(chosen)),
      act('Select', () => { state.selected = new Set(); renderListBody(); }));
  }
  return h('div', { class: 'failed-bar', role: 'group',
    'aria-label': selecting ? 'Selected conversations' : 'Failed conversations' }, ...children);
}

function failedRowActions(conv) {
  return h('div', { class: 'act-row row-actions' },
    h('button', { class: 'act act-quiet', type: 'button', onclick: () => retryConversations([conv.conversation_id]) }, 'Retry'),
    h('button', { class: 'act act-quiet', type: 'button', onclick: () => openCancelThreadsSheet([conv.conversation_id]) }, 'Cancel'));
}

/** A row carries an unviewed answer: one landed and nothing has viewed it
 *  since. The single markable-as-read predicate — the selection bar's
 *  enabled state and the bulk mark itself both read it, so the button can
 *  never offer a mark the post loop would skip. */
function unreadAnswer(conv) {
  return Boolean(conv && conv.answer_landed_at &&
    !(conv.viewed_at && Date.parse(conv.viewed_at) >= Date.parse(conv.answer_landed_at)));
}

/** The ready bulk bar (vi-4b1dc98517b9; re-read vi-19c1b3e037c7, 2026-10-18):
 *  the failed bar's idiom over the Ready rows — a count and one Select
 *  action, rendered above the first Ready row once two or more answers are
 *  waiting. The course correction retired this bar's own "Mark all read":
 *  the operator reads the inbox like mail — select threads, then mark the
 *  CHOSEN ones read from the selection bar — so the bar's Select enters
 *  selection mode with the Ready rows prechosen, two taps to clear the pile
 *  and a choice retained. */
function readyBulkBar(rows) {
  return h('div', { class: 'ready-bar failed-bar', role: 'group', 'aria-label': 'Ready answers' },
    h('span', { class: 'ready-bar-count failed-bar-count' }, rows.length + ' ready'),
    h('button', {
      class: 'act act-quiet', type: 'button',
      'aria-label': 'Select the ready conversations', title: 'Select the ready conversations',
      onclick: () => {
        state.selected = new Set(rows.map((r) => r.conversation_id));
        renderListBody();
      },
    }, 'Select'));
}

/** Rows shown before a long list folds behind "Show all N". */
const TODO_VISIBLE_ROWS = 5;
/** The fold's own state: memory only, so it survives re-renders, not reloads. */
let todoShowAll = false;
/** The section's collapsed state is a UI preference under its own key — never
 *  the to-do data (that is server-side; LS_TODOS is migration-only). */
const LS_TODO_COLLAPSED = 'vi.todos.collapsed';

function todoCollapsedPref() {
  try { return localStorage.getItem(LS_TODO_COLLAPSED) === '1'; } catch { return false; }
}

function todoSetCollapsedPref(collapsed) {
  try { localStorage.setItem(LS_TODO_COLLAPSED, collapsed ? '1' : '0'); } catch { /* private mode: page-only */ }
}

/** Chevron for the collapse toggle: pointing down when collapsed, up when open. */
function todoChevronIcon(size, tone, up) {
  return strokeIcon(size, tone, up ? ['M18 15l-6-6-6 6'] : ['M6 9l6 6 6-6']);
}

/** Plus — the add row's glyph, the same round-primary idiom as the Notes send. */
function todoPlusIcon(size, tone) {
  return strokeIcon(size, tone, ['M12 5v14', 'M5 12h14']);
}

/** A re-render replaces the control that was just tapped; put focus back on
 *  its successor so keyboard users never fall back to <body>. */
function todoRefocus(selector) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const next = document.querySelector(selector);
  if (next && typeof next.focus === 'function') next.focus({ preventScroll: true });
}

/**
 * To-do section renderer — tenant-scoped server-backed list shown at the
 * top of the inbox. Allows adding, completing, and removing items.
 *
 * One quiet card in the Notes panel's idiom (vi-1eda1eb2e7b2): a header row
 * with the count and a collapse toggle, then a vertical checklist — open
 * items first, done ones below — and the compose row under it.
 */
function renderTodoSection() {
  const todos = todoState.items;
  const openItems = todos.filter((t) => !t.done);
  const doneItems = todos.filter((t) => t.done);
  const ordered = openItems.concat(doneItems);
  const activeCount = openItems.length;
  const doneCount = doneItems.length;
  const collapsed = todoCollapsedPref();

  const container = h('div', { class: 'todo-section', role: 'group', 'aria-label': 'To-do list' });

  // Header: title, a quiet count, and the section's own actions on the right.
  const countText = activeCount > 0
    ? activeCount + ' open'
    : (doneCount > 0 ? 'All done' : '');
  const header = h('div', { class: 'todo-header' },
    h('span', { class: 'todo-title' }, 'To-do'),
    countText ? h('span', { class: 'todo-count' }, countText) : null,
    h('div', { class: 'todo-head-actions' },
      doneCount > 0 ? h('button', {
        class: 'todo-clear', type: 'button',
        'aria-label': 'Clear ' + doneCount + ' completed item' + (doneCount === 1 ? '' : 's'),
        onclick: () => {
          if (doneCount === 0) return;
          if (!confirm('Clear ' + doneCount + ' completed item' + (doneCount === 1 ? '' : 's') + '?')) return;
          clearCompletedTodos();
        }
      }, 'Clear done') : null,
      h('button', {
        class: 'todo-collapse', type: 'button',
        'aria-expanded': collapsed ? 'false' : 'true',
        'aria-label': collapsed ? 'Expand to-dos' : 'Collapse to-dos',
        onclick: () => {
          todoSetCollapsedPref(!collapsed);
          renderTodoStripIntoDom();
          todoRefocus('.todo-collapse');
        },
      }, todoChevronIcon(20, 'currentColor', !collapsed))
    )
  );
  container.append(header);
  if (collapsed) { todoRenderedSig = todoSignature(); return container; }

  // The checklist: open items in their existing order, then the done ones.
  const list = h('ul', { class: 'todo-list', role: 'list' });
  if (ordered.length === 0) {
    list.append(h('li', { class: 'todo-empty' }, 'Nothing to do. Add one below.'));
  }
  const folded = !todoShowAll && ordered.length > TODO_VISIBLE_ROWS;
  const visible = folded ? ordered.slice(0, TODO_VISIBLE_ROWS) : ordered;
  for (const todo of visible) {
    const li = h('li', { class: 'todo-item' + (todo.done ? ' todo-done' : ''), 'data-todo-id': todo.id },
      h('button', {
        class: 'todo-toggle', type: 'button', role: 'checkbox',
        'aria-checked': todo.done ? 'true' : 'false',
        'aria-label': todo.done ? 'Mark as active' : 'Mark as done',
        onclick: () => {
          toggleTodo(todo.id);
        }
      }, checkIcon(12, 'currentColor')),
      // Tapping the text unfolds the row: one line by default, the whole
      // text when expanded (CSS .todo-item.todo-expanded .todo-text).
      h('span', {
        class: 'todo-text', title: todo.text,
        onclick: (e) => {
          const row = e && e.currentTarget && e.currentTarget.parentElement;
          if (row && row.classList) row.classList.toggle('todo-expanded');
        },
      }, todo.text),
      h('button', {
        class: 'todo-delete', type: 'button',
        'aria-label': 'Delete this to-do', title: 'Delete',
        onclick: (e) => {
          e.stopPropagation();
          deleteTodo(todo.id);
        }
      }, crossIcon(14, 'currentColor'))
    );
    list.append(li);
  }
  if (ordered.length > TODO_VISIBLE_ROWS) {
    list.append(h('li', { class: 'todo-more' },
      h('button', {
        class: 'todo-more-btn', type: 'button',
        onclick: () => { todoShowAll = !todoShowAll; renderTodoStripIntoDom(); todoRefocus('.todo-more-btn'); },
      }, todoShowAll ? 'Show less' : 'Show all ' + ordered.length)));
  }

  // Add row: the Notes compose idiom — a pill field with optional mic button + round accent button.
  const input = h('input', {
    class: 'field todo-input', type: 'text',
    placeholder: 'Add a to-do', 'aria-label': 'Add a to-do',
  });
  // A rebuild (the list changed) puts back what was typed or dictated.
  input.value = todoDraft;
  const submit = h('button', {
    class: 'todo-submit', type: 'button', 'aria-label': 'Add to-do', disabled: !todoDraft.trim(),
  }, todoPlusIcon(24, 'currentColor'));

  // Mic: dictate a to-do with the same recorder the Notes add field uses. With
  // the box empty the dictated to-do goes straight onto the list; with text
  // already typed, the take completes that text in the box for review.
  const onTranscript = (text) => {
    const said = String(text || '').trim();
    if (!said) return;
    // The section re-renders whenever the list changes, so the closure's input
    // may be detached: read the field that is in the page now.
    const live = typeof document !== 'undefined' && document.querySelector
      ? document.querySelector('.todo-section .todo-input') : null;
    if (!live) { addTodo(said.slice(0, TODO_TEXT_MAX)); return; } // section folded away: keep the take
    if (!live.value.trim()) { todoDraft = ''; addTodo(said.slice(0, TODO_TEXT_MAX)); return; } // empty box: no check needed
    live.value = (live.value.trim() + ' ' + said).slice(0, TODO_TEXT_MAX);
    todoDraft = live.value;
    const liveSubmit = document.querySelector('.todo-section .todo-submit');
    if (liveSubmit) liveSubmit.disabled = false;
    if (typeof live.focus === 'function') live.focus();
  };
  const rec = typeof stepRecorderControls === 'function'
    ? stepRecorderControls('todo-add', 'Record a to-do', onTranscript, () => {})
    : null;
  const add = () => {
    const value = input.value.trim();
    if (!value) return;
    todoDraft = '';
    addTodo(value);
    input.value = '';
    submit.disabled = true;
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  input.addEventListener('input', () => { todoDraft = input.value; submit.disabled = !input.value.trim(); });
  submit.addEventListener('click', add);
  // div.todo-field holds the input + (when rec exists) rec.btn + rec.status.
  const fieldDiv = h('div', { class: 'todo-field' + (rec ? ' has-rec' : '') }, input, rec ? rec.btn : null, rec ? rec.status : null);
  const addRow = h('div', { class: 'todo-add' }, fieldDiv, submit);

  container.append(list, addRow);
  todoRenderedSig = todoSignature();
  return container;
}

/** Mark the given threads' current answers read through POST
 *  /conversations/:id/viewed — the same endpoint a thread open posts, so the
 *  server-side rule (write only while the answer is unviewed) is the single
 *  gate; a thread that turned Viewed mid-flight simply no-ops. Rows without
 *  an unviewed answer (`unreadAnswer`) are skipped, every post is registered
 *  in `viewPosts` (dropped again on failure) so the auto view-marker never
 *  double-posts, the button is disabled while the posts fly, and on
 *  completion selection mode ends — the sibling bulk actions' idiom — before
 *  the forced refresh brings the rows down to the history band. */
async function markConversationsRead(rows, button) {
  if (button) button.disabled = true;
  const pending = [];
  for (const conv of rows) {
    if (!unreadAnswer(conv)) continue;
    const key = conv.conversation_id + '|' + conv.answer_landed_at;
    if (viewPosts.has(key)) continue;
    viewPosts.add(key);
    pending.push(
      api('/conversations/' + encodeURIComponent(conv.conversation_id) + '/viewed', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      }).catch((e) => {
        viewPosts.delete(key);
        if (e && e.status === 401) return undefined;
        return 'failed';
      }));
  }
  const results = await Promise.all(pending);
  if (results.includes(undefined)) return; // session expired — login is already up
  const failed = results.filter((r) => r === 'failed').length;
  if (failed > 0) {
    if (button) button.disabled = false;
    showNotice(failed === results.length
      ? 'Could not mark those as read — try again in a moment.'
      : 'Marked ' + (results.length - failed) + ' of ' + results.length + ' as read. The rest could not be marked.');
  }
  state.selected = null;
  await refreshConversations(true);
}

/** A row's contextual bottom sheet (2026-09-18): feed
 *  `openConversationActionsSheet`'s menu idiom, opened from a row's long-press
 *  or ellipsis. Feedback is always offered; Stop for an in-flight row; Retry
 *  and Cancel for a failed row; and for ANY row, Select — entry into
 *  multi-select, with the row already chosen. The sheet closes itself before
 *  the action runs; the cancel sheet re-presents its own confirm. */
function openRowActionsSheet(conv) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  const closeThen = (fn) => () => { closeSheet(); fn(); };
  const rows = [
    h('button', {
      class: 'menu-row', type: 'button',
      onclick: closeThen(() => openFeedbackSheet({ about: conv.conversation_id, title: conversationLines(conv).title })),
    }, flagIcon(18, 'currentColor'), h('span', {}, 'Give feedback')),
  ];
  // Fork / Rename (2026-12-07): order is Give feedback, Fork conversation,
  // Rename, Pin/Unpin, …
  rows.push(forkMenuRow(conv));
  rows.push(renameMenuRow(conv));
  // Pinned conversations (2026-11-30): Pin / Unpin keeps the conversation at
  // the top of the Recent list.
  rows.push(pinMenuRow(conv));
  // Acknowledge (waiting-band cleanup, 2026-09-23): closure for a stored
  // next_action the system can never observe completing. The payload only
  // carries ACTIONABLE values — suppressed none-leading/agent-ask strings
  // never reach the client — so a non-empty field here means the row is
  // offering a real-life to-do the operator can mark handled.
  if (String(conv.next_action || '').trim()) {
    rows.push(h('button', {
      class: 'menu-row', type: 'button',
      'aria-label': 'Mark this conversation as handled', title: 'Mark this conversation as handled',
      onclick: closeThen(() => acknowledgeConversation(conv)),
    }, ackIcon(18, 'currentColor'), h('span', {}, 'Done')));
  }
  if (steerableConversation(conv)) {
    rows.push(h('button', {
      class: 'menu-row', type: 'button',
      onclick: closeThen(() => openComposer({ continuesTaskId: conv.latest_task_id, conv })),
    }, planeIcon(18, 'currentColor'), h('span', {}, 'Redirect')));
  }
  if (ACTIVE_STATUSES.includes(conv.status)) {
    rows.push(h('button', {
      class: 'menu-row', type: 'button',
      onclick: closeThen(() => openStopConfirmSheet(conv)),
    }, stopIcon(18, 'currentColor'), h('span', {}, 'Stop')));
  }
  if (conv.status === 'failed') {
    rows.push(h('button', {
      class: 'menu-row', type: 'button',
      onclick: closeThen(() => retryConversations([conv.conversation_id])),
    }, playIcon(18, 'currentColor'), h('span', {}, 'Retry')));
    rows.push(h('button', {
      class: 'menu-row', type: 'button',
      onclick: closeThen(() => openCancelThreadsSheet([conv.conversation_id])),
    }, trashIcon(18, 'currentColor'), h('span', {}, 'Cancel')));
  }
  // Select opens the list's selection mode, whose bar lives in the list
  // body — offered exactly where that body renders (2026-10-18): the list
  // view, and the split desktop's list pane beside an open conversation.
  // The archive's rows have no selection bar to follow.
  if (state.view === 'list' || (state.view === 'conversation' && isSplitViewport())) {
    rows.push(h('button', {
      class: 'menu-row', type: 'button',
      onclick: closeThen(() => {
        state.selected = new Set([conv.conversation_id]);
        renderListBody();
      }),
    }, checkIcon(18, 'currentColor'), h('span', {}, selectingLabel(conv))));
  }
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Conversation actions', tabindex: '-1',
  },
    h('div', { class: 'pill-row' },
      h('span', { class: 'pill' }, 'Conversation'),
      h('span', { class: 'sheet-secondary' }, 'about ' + sheetTargetQuote(conv))),
    h('div', { class: 'menu-rows' }, ...rows));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
}

/** The row menu's Select entry labels itself once the user is already in
 *  multi-select (the row is picked: "Selected" reads back the state). */
function selectingLabel(conv) {
  if (state.selected !== null && state.selected.has(conv.conversation_id)) return 'Selected';
  return 'Select';
}

/** Retry each thread through POST /conversations/:id/retry, one by one, and
 *  say plainly when some could not be retried. A thread counts as retried
 *  when at least one of its failures was (a 200 can carry only skipped or
 *  refused outcomes, e.g. a lost recording). */
/** A voice note the server could not hear (transcribe_failed): re-run the
 * SAVED recording through transcription instead of making the operator record
 * again. The server mints a retry task in the same conversation; the poll
 * picks the new turn up. */
async function retranscribeTask(task) {
  try {
    await api('/tasks/' + encodeURIComponent(task.task_id) + '/retranscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    showNotice('Trying to hear that recording again.');
  } catch (e) {
    if (e && e.status === 401) return;
    showNotice('Could not try that recording again.');
  }
  await refreshConversations(true);
}

async function retryConversations(ids) {
  let done = 0;
  let failed = 0;
  for (const id of ids) {
    try {
      const body = await api('/conversations/' + encodeURIComponent(id) + '/retry', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const outcomes = body && Array.isArray(body.retried) ? body.retried : [];
      if (outcomes.some((o) => o && o.outcome === 'retried')) done += 1;
      else failed += 1;
    } catch (e) {
      if (e && e.status === 401) return;
      failed += 1;
    }
  }
  state.selected = null;
  if (failed > 0) {
    showNotice(done === 0 ? 'Could not retry that.' : 'Retried ' + done + ' of ' + ids.length + '. The rest could not be retried.');
  }
  await refreshConversations(true);
}

/** Cancel always confirms: a Failed thread can also hold running work. */
function openCancelThreadsSheet(ids) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  const question = ids.length === 1 ? 'Cancel this conversation?' : 'Cancel ' + ids.length + ' conversations?';
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': question, tabindex: '-1',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, question)),
    h('div', { class: 'act-row' },
      h('button', {
        class: 'act act-quiet', type: 'button',
        onclick: () => { closeSheet(); cancelConversations(ids); },
      }, 'Yes, cancel'),
      h('button', {
        class: 'act act-quiet', type: 'button',
        onclick: closeSheet,
      }, ids.length === 1 ? 'Keep it' : 'Keep them')));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
}

/** Cancel each thread through POST /conversations/:id/cancel. A thread with
 *  any refused task counts as not cancelled; an empty `tasks` list means
 *  nothing was left to cancel, which is success. */
async function cancelConversations(ids) {
  let done = 0;
  let failed = 0;
  for (const id of ids) {
    try {
      const body = await api('/conversations/' + encodeURIComponent(id) + '/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const outcomes = body && Array.isArray(body.tasks) ? body.tasks : [];
      if (outcomes.some((o) => o && o.outcome === 'refused')) failed += 1;
      else done += 1;
    } catch (e) {
      if (e && e.status === 401) return;
      failed += 1;
    }
  }
  state.selected = null;
  if (failed > 0) {
    showNotice(done === 0 ? 'Could not cancel that.' : 'Cancelled ' + done + ' of ' + ids.length + '. The rest could not be cancelled.');
  }
  await refreshConversations(true);
}

/** Acknowledge (waiting-band cleanup, 2026-09-23): the operator's closure for
 *  a stored next_action the system can never observe completing — POST
 *  /conversations/:id/acknowledge clears the field and stamps viewed_at
 *  server-side, so the thread drops out of the needs-you/waiting bands on the
 *  next refresh. No reload: the open thread re-derives (the Next line and
 *  this affordance disappear) and the list refreshes for when we go back. */
async function acknowledgeConversation(conv) {
  try {
    await api('/conversations/' + encodeURIComponent(conv.conversation_id) + '/acknowledge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
  } catch (e) {
    if (e && e.status === 401) return;
    showNotice('Could not mark that as handled.');
    return;
  }
  if (state.view === 'conversation' && state.conversationId === conv.conversation_id) {
    await refreshConversation();
  }
  await refreshConversations(true);
}

// ---------------------------------------------------------------------------
// Pinned conversations (2026-11-30, schema v29): Pin / Unpin in both
// conversation sheets; a pinned conversation heads the Recent list under
// "Pinned" (renderListBody) whatever its age. The server stores the stamp
// (POST /conversations/:id/pin); other devices follow through the ledger
// `changed` push and listSignature.
// ---------------------------------------------------------------------------

/** The freshest pin stamp the client holds for a conversation: the open
 *  conversation's payload, then the Recent rows, then the archive rows, then
 *  the (possibly stale) object a sheet was opened with. null = not pinned. */
function conversationPinnedAt(conv) {
  const id = conv && conv.conversation_id;
  if (state.conversation && state.conversation.conversation_id === id) return state.conversation.pinned_at || null;
  const row = (state.conversations || []).find((c) => c.conversation_id === id);
  if (row) return row.pinned_at || null;
  const archived = state.archive && Array.isArray(state.archive.rows)
    ? state.archive.rows.find((c) => c.conversation_id === id) : undefined;
  if (archived) return archived.pinned_at || null;
  return (conv && conv.pinned_at) || null;
}

/** Writes one conversation's pin stamp into every client copy (the Recent
 *  rows, the open conversation, the archive rows) and re-renders the list
 *  surface on screen: the Recent list (also the split desktop's list pane)
 *  or the archive. */
function applyLocalPin(id, pinnedAt) {
  for (const c of state.conversations || []) if (c.conversation_id === id) c.pinned_at = pinnedAt;
  if (state.conversation && state.conversation.conversation_id === id) state.conversation.pinned_at = pinnedAt;
  if (state.archive && Array.isArray(state.archive.rows)) {
    for (const c of state.archive.rows) if (c.conversation_id === id) c.pinned_at = pinnedAt;
  }
  if (state.view === 'list' || (state.view === 'conversation' && isSplitViewport())) renderListBody();
  else if (state.view === 'archive') renderArchiveBody();
}

/** Pin or unpin, optimistically: the rows flip and the toast confirms at
 *  once, then the POST settles the server's stamp and the list refreshes; a
 *  failed write puts the old state back and says so (a lost session says
 *  nothing — the login sheet is already up). */
async function toggleConversationPin(conv) {
  const id = conv.conversation_id;
  const before = conversationPinnedAt(conv);
  const pin = before === null;
  applyLocalPin(id, pin ? new Date().toISOString() : null);
  showNotice(pin ? 'Pinned' : 'Unpinned');
  let body;
  try {
    body = await api('/conversations/' + encodeURIComponent(id) + '/pin', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: pin }),
    });
  } catch (e) {
    applyLocalPin(id, before);
    if (e && e.status === 401) return;
    showNotice(pin ? 'Could not pin that.' : 'Could not unpin that.');
    return;
  }
  applyLocalPin(id, body && typeof body.pinned_at === 'string' ? body.pinned_at : null);
  await refreshConversations(true);
}

/** The Pin / Unpin entry both conversation sheets carry (the row long-press
 *  sheet and the open conversation's ⋯ sheet). The sheet closes first. */
function pinMenuRow(conv) {
  const pinned = conversationPinnedAt(conv) !== null;
  return h('button', {
    class: 'menu-row', type: 'button',
    onclick: () => { closeSheet(); toggleConversationPin(conv); },
  }, notesGlyph('pin', 18), h('span', {}, pinned ? 'Unpin' : 'Pin'));
}

/** A trunk with two branches — "fork this conversation" (strokeIcon idiom). */
function forkIcon(size, tone) {
  return strokeIcon(size, tone, ['M6 4v16', 'M6 9c7 0 7-5 12-5', 'M6 14c7 0 7 5 12 5']);
}

/** The Fork entry both conversation sheets carry (2026-12-07): opens the
 *  fork sheet about this conversation. The sheet closes first. */
function forkMenuRow(conv) {
  return h('button', {
    class: 'menu-row', type: 'button',
    onclick: () => { closeSheet(); openForkSheet({ about: conv.conversation_id, title: conversationLines(conv).title }); },
  }, forkIcon(18), h('span', {}, 'Fork conversation'));
}

/** The Rename entry both conversation sheets carry (2026-12-07). The sheet
 *  closes first. The pencil is the existing notesPencilIcon (reuse, 2026-12-07). */
function renameMenuRow(conv) {
  return h('button', {
    class: 'menu-row', type: 'button',
    onclick: () => { closeSheet(); openRenameSheet(conv); },
  }, notesPencilIcon(18), h('span', {}, 'Rename'));
}

/** Writes one conversation's title into every client copy (Recent rows, the
 *  open conversation, the archive rows) and re-renders the list on screen. */
function applyLocalTitle(id, title) {
  for (const c of state.conversations || []) if (c.conversation_id === id) c.title = title;
  if (state.conversation && state.conversation.conversation_id === id) state.conversation.title = title;
  if (state.archive && Array.isArray(state.archive.rows)) {
    for (const c of state.archive.rows) if (c.conversation_id === id) c.title = title;
  }
  if (state.view === 'list' || (state.view === 'conversation' && isSplitViewport())) renderListBody();
  else if (state.view === 'archive') renderArchiveBody();
}

/** Rename, optimistic like a pin: the rows flip at once, the POST settles the
 *  stored title, and a failure puts the old one back. */
async function saveConversationTitle(conv, before, title) {
  const id = conv.conversation_id;
  applyLocalTitle(id, title);
  let body;
  try {
    body = await api('/conversations/' + encodeURIComponent(id) + '/title', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
  } catch (e) {
    applyLocalTitle(id, before);
    if (e && e.status === 401) return;
    showNotice('Could not rename that.');
    return;
  }
  showNotice(body && body.summary_refresh === 'queued'
    ? 'Renamed. Its summary will update in a moment.'
    : 'Renamed.');
  if (state.view === 'conversation' && state.conversationId === id) await refreshConversation();
  await refreshConversations(true);
}

/** The rename sheet (2026-12-07): one field, prefilled with the current title.
 *  Save with a blank value keeps the sheet up; a real save closes it first and
 *  writes optimistically through saveConversationTitle. */
function openRenameSheet(conv) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  const before = conversationLines(conv).title;
  const input = h('input', {
    class: 'field', type: 'text', maxlength: '60', value: String(before || '').slice(0, 60),
    'aria-label': 'Conversation title',
  });
  const cancel = h('button', {
    class: 'act act-quiet icon-btn', type: 'button', 'aria-label': 'Cancel', title: 'Cancel',
  }, crossIcon(18, 'currentColor'));
  const save = h('button', { class: 'act act-primary', type: 'button' }, 'Save');
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Rename conversation',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Rename conversation')),
    input,
    h('div', { class: 'act-row' }, save, cancel));
  cancel.addEventListener('click', closeSheet);
  const commit = () => {
    const value = input.value.trim();
    if (!value) { showNotice('The title cannot be empty.'); input.focus(); return; }
    closeSheet();
    saveConversationTitle(conv, before, value);
  };
  save.addEventListener('click', commit);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } });
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  input.focus();
  input.select();
}

async function refreshConversations(force) {
  let conversations;
  let total = 0;
  try {
    const body = await api('/conversations?view=recent', { conditional: true });
    // The server hides a thread with no status (a rejected mis-tap recording,
    // or failures already retried) and sorts by status rank, then newest
    // update; `total` stays the whole tenant's count.
    conversations = Array.isArray(body.conversations) ? body.conversations : [];
    if (Number.isInteger(body.total)) total = body.total;
  } catch (e) {
    if (e.status === 401 || e.status === 0) return;
    const slot = document.getElementById('list-notice-slot');
    if (slot) slot.replaceChildren(
      notice('Could not load: ' + e.message),
      h('button', {
        class: 'act act-quiet', type: 'button',
        onclick: () => refreshConversations(),
      }, 'Try again'));
    else showNotice('Could not load: ' + e.message);
    return;
  }
  clearNotice();
  state.conversations = conversations;
  state.total = total || conversations.length;
  maybeNotify(conversations);
  maybeRefreshSystemBadge(); // the one System control's badge + infra notifications (2026-10-29)
  uploadLegacyReadMarks(conversations).catch(() => {});
  const sig = listSignature(conversations);
  if (!force && sig === state.listSignature) return;
  state.listSignature = sig;
  if (state.view === 'triage') renderTriageBody();
  else if (state.view === 'list' || (state.view === 'conversation' && isSplitViewport())) {
    if (!force && listRenderHeld()) {
      listHold.pending = true;
      flushHeldListRender();
    } else {
      listHold.pending = false;
      const renderT0 = perfNow();
      renderListBody();
      perfAfterRender('list', renderT0, conversations.length);
    }
  }
}

// ---------------------------------------------------------------------------
// System status view (operator-only live PA usage dashboard)
// ---------------------------------------------------------------------------

let systemPollTimer = null;

function stopSystemPolling() {
  if (systemPollTimer) clearInterval(systemPollTimer);
  systemPollTimer = null;
}

function startSystemPolling() {
  stopSystemPolling();
  refreshSystemStatus();
  systemPollTimer = setInterval(refreshSystemStatus, 3000);
}

/**
 * The unified System surface (2026-10-29): one control, one surface, three
 * sections — Needs attention, Activity, Settings. Everything that is not a
 * conversation lives here; conversations stay uncluttered. `focusId` names an
 * attention/activity row to highlight (a notification's #sys= deep link, or
 * the Android wrapper's VIPage.openSystem).
 */
function showSystem(focusId) {
  state.view = 'system';
  state.conversationId = null;
  state.conversation = null;
  state.systemFocusId = focusId || null;
  stopPolling(); // this view has its own poll loop; the conversations poll is idle here
  disconnectStream();
  const body = h('div', { class: 'rows', id: 'system-body', 'aria-live': 'polite' }, notice('Loading…'));
  viewRoot().replaceChildren(
    h('div', null,
      backBar('System', 'All answers', () => history.back()),
      body));
  startSystemPolling();
  if (state.offline) showNotice('You appear to be offline — showing the last known status.');
  focusViewHeading();
}

function statRow(label, value, tone) {
  // UI redesign phase 3 (WP-B): a 1fr auto baseline grid — numbers right-align
  // in one column of truth; tone is the optional .state tone class
  // ('status-problem' for a down health row). Only caller: renderSystemBody.
  return h('div', { class: 'stat-row' }, h('span', { class: 'meta' }, label),
    h('span', { class: 'state' + (tone ? ' ' + tone : '') }, value));
}

function fmtBytes(n) {
  if (typeof n !== 'number' || !isFinite(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return v.toFixed(v >= 10 || i === 0 ? 0 : 1) + ' ' + units[i];
}

function fmtUptime(secs) {
  if (typeof secs !== 'number' || !isFinite(secs)) return '—';
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  return (days > 0 ? days + 'd ' : '') + hours + 'h ' + mins + 'm';
}

function fmtGeneratedAt(secs) {
  if (typeof secs !== 'number' || !isFinite(secs)) return null;
  return new Date(secs * 1000).toISOString();
}

// ---------------------------------------------------------------------------
// Unified System surface (2026-10-29): one control, one surface, three
// sections — Needs attention → Activity → Settings. Everything that is not a
// conversation lives behind the one System control; infrastructure
// notifications point here and never enter a conversation.
// ---------------------------------------------------------------------------

/** Plain word for an Activity/attention state token (server-sent). */
function systemStateWord(s) {
  const map = {
    starting: 'Starting', working: 'Working', blocked: 'Blocked',
    done: 'Done', failed: 'Failed', 'needs you': 'Needs You',
    ran: 'Ran', skipped: 'Skipped',
    HEALTHY: 'Healthy', FIXED: 'Fixed', DEGRADED: 'Degraded', BLOCKED: 'Blocked',
    'validation-failed': 'Didn’t pass checks',
    'rejected_stale': 'Set aside — out of date',
    'rejected stale': 'Set aside — out of date',
    'rejected_auto': 'Looked at, not applied',
    'rejected auto': 'Looked at, not applied',
    'not-due': 'Not due yet',
    'failure-backoff': 'Waiting after a failure',
    'report-only': 'Watch only',
    'no run yet': 'No run yet',
  };
  return map[s] || (s ? String(s) : '');
}

/** One Activity row's tier: 'problem' (failed / needs you / didn't pass
 *  checks / blocked) or 'quiet' (everything else). Drives row styling and
 *  the collapsed summary. A finding row whose detail starts with a digit
 *  greater than 0 counts as a problem; 0 occurrences is quiet. */
function systemActivityTier(item) {
  const word = systemStateWord(item.state);
  if (word === 'Failed' || word === 'Needs You' || word === 'Blocked' ||
    word === 'Didn’t pass checks') return 'problem';
  if (item.kind === 'finding') {
    const m = /^\D*0*(\d+)/.exec(String(item.detail || ''));
    if (m && Number(m[1]) > 0) return 'problem';
  }
  return 'quiet';
}

/** One Needs-attention row — a POINTER, not a turn: it opens the detail it
 *  names (the linked conversation for rows carrying a vi- task; otherwise its
 *  Activity counterpart, scrolled into view) and never enters a conversation
 *  by itself. */
function systemAttentionRow(item) {
  const focused = state.systemFocusId && item.id === state.systemFocusId;
  return h('button', {
    class: 'system-row system-attention-row' + (focused ? ' sys-focus' : ''),
    id: 'sys-att-' + item.id,
    type: 'button',
    onclick: () => {
      if (item.taskId && String(item.taskId).indexOf('vi-') === 0) {
        navigate('conversation', item.taskId);
        return;
      }
      if (item.kind === 'doctor-problem') {
        navigate('settings', 'health');
        return;
      }
      openFailureSheet(item);
    },
  },
    h('div', { class: 'system-row-title' }, item.title),
    item.detail ? h('div', { class: 'system-row-detail' }, item.detail) : null,
    h('div', { class: 'row-meta' },
      relativeTime(item.at),
      item.kind === 'lane-escalated' ? h('span', { class: 'state' }, 'Needs You') : null));
}

/** The Needs-attention section: failures only, by construction — the server
 *  derivation (system-surface.ts deriveAttention) never emits healthy rows,
 *  so an empty list really is "nothing needs you". */
function systemAttentionSection(items) {
  return h('section', { class: 'list-block' },
    h('div', { class: 'row-head' },
      h('span', { class: 'list-block-title' }, 'Needs attention'),
      h('span', { class: 'meta sys-count', hidden: items.length === 0 },
        items.length === 1 ? '1 item' : items.length + ' items')),
    items.length === 0
      ? [emptyBlock('Nothing needs you.', 'The system is running cleanly.')]
      : items.map(systemAttentionRow));
}

/** The raw error text behind a failure, cleaned for reading: drop the
 *  `Command failed: …` first line when a real error sentence follows it,
 *  collapse carriage returns, trim, cap at 600 chars. Returns '' when there
 *  is nothing to show — the sheet then says no message was recorded. */
function cleanFailureError(raw) {
  let s = String(raw || '').replace(/\r/g, '');
  const lines = s.split('\n');
  if (lines.length > 1 && /^Command failed:/.test(lines[0].trim())) {
    const rest = lines.slice(1).join('\n');
    if (rest.indexOf('❌') !== -1 || /error|failed|exception/i.test(rest)) lines.splice(0, 1);
  }
  s = lines.join('\n').trim();
  if (!s) return '';
  if (s.length > 600) s = s.slice(0, 600).trimEnd() + '…';
  return s;
}

/** The failure-detail sheet behind one Needs-attention row (the dead-end fix,
 *  vi-d96e3cbcf2e1): scrim + .sheet in the conversation-actions idiom. Loads
 *  GET /system/failure?id=… once per id and caches it in state.failureSheet
 *  for the life of the view. */
async function openFailureSheet(item) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': item.title, tabindex: '-1',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'What failed')),
    h('div', { class: 'menu-rows', id: 'failure-sheet-body' },
      h('p', { class: 'meta' }, 'Loading the details…')));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
  const cached = state.failureSheet && state.failureSheet.id === item.id
    ? state.failureSheet : null;
  if (cached && cached.detail) {
    renderFailureSheetBody(item, cached.detail);
    return;
  }
  let detail;
  try {
    const body = await api('/system/failure?id=' + encodeURIComponent(item.id));
    detail = body && body.failure ? body.failure : null;
    if (!detail) throw new Error('no detail');
  } catch (e) {
    if (e && e.status === 401) return;
    renderFailureSheetError(item);
    return;
  }
  state.failureSheet = { id: item.id, detail };
  if (sheetEl) renderFailureSheetBody(item, detail);
}

/** The sheet's error state — never a silent fail. */
function renderFailureSheetError(item) {
  const body = sheetEl && sheetEl.querySelector('#failure-sheet-body');
  if (!body) return;
  body.replaceChildren(
    h('p', { class: 'meta' }, 'Could not load the details — try again.'),
    h('button', {
      class: 'act act-quiet', type: 'button',
      onclick: () => openFailureSheet(item),
    }, 'Retry'));
}

/** The sheet's loaded state: what failed, why (the cleaned error), the
 *  attempts/first-seen/last-attempted facts — or, for a background run, its
 *  state, note and start time. Footer: Investigate (asks the assistant) and
 *  Close. */
function renderFailureSheetBody(item, detail) {
  const body = sheetEl && sheetEl.querySelector('#failure-sheet-body');
  if (!body) return;
  const nodes = [];
  nodes.push(h('p', { class: 'system-row-title' }, detail.title || item.title));
  if (detail.kind === 'lane') {
    nodes.push(h('p', { class: 'sys-failure-why' },
      systemStateWord(detail.state) + (detail.note ? ' — ' + detail.note : '')));
    if (detail.startedAt) {
      nodes.push(h('p', { class: 'sys-failure-meta' },
        h('span', { class: 'meta' }, 'Started'),
        h('span', null, relativeTime(detail.startedAt))));
    }
  } else {
    const cleaned = cleanFailureError(detail.lastError);
    nodes.push(h('p', { class: 'sys-failure-why' },
      cleaned || 'No error message was recorded.'));
    const attempts = detail.attempts;
    nodes.push(h('p', { class: 'sys-failure-meta' },
      h('span', { class: 'meta' }, 'Attempts'),
      h('span', null, attempts === 1 ? '1 failed attempt'
        : (typeof attempts === 'number' ? attempts + ' failed attempts' : 'Not recorded'))));
    if (detail.firstSeenAt) {
      nodes.push(h('p', { class: 'sys-failure-meta' },
        h('span', { class: 'meta' }, 'First seen'),
        h('span', null, relativeTime(detail.firstSeenAt))));
    }
    if (detail.lastAttemptAt) {
      nodes.push(h('p', { class: 'sys-failure-meta' },
        h('span', { class: 'meta' }, 'Last attempted'),
        h('span', null, relativeTime(detail.lastAttemptAt))));
    }
  }
  const investigateLabel = h('span', null, 'Investigate');
  nodes.push(h('div', { class: 'act-row' },
    h('button', {
      class: 'act act-primary', type: 'button',
      onclick: async (ev) => {
        const btn = ev && ev.currentTarget;
        if (btn) btn.disabled = true;
        investigateLabel.textContent = 'Asking…';
        try {
          await investigateFailure(detail);
          closeSheet();
          showNotice('Asked the assistant to investigate — the reply lands in your inbox.');
        } catch (e) {
          if (e && e.status === 401) return;
          showNotice('Could not start the investigation — try again.');
          if (btn) btn.disabled = false;
          investigateLabel.textContent = 'Investigate';
        }
      },
    }, investigateLabel),
    h('button', { class: 'act act-quiet', type: 'button', onclick: closeSheet }, 'Close')));
  body.replaceChildren(...nodes);
}

/** Hand the failure to the assistant through the ordinary text-task path —
 *  the same POST /tasks JSON the composer sends for typed requests. */
async function investigateFailure(detail) {
  const cleaned = cleanFailureError(detail.lastError);
  const text = 'Investigate this failure and reply with what is wrong and how to fix it. '
    + (detail.title || detail.brief || 'This failure')
    + '. Attempts so far: ' + (typeof detail.attempts === 'number' ? detail.attempts : 'not recorded')
    + '. Last error: ' + (cleaned ? cleaned.slice(0, 400) : 'none recorded');
  await api('/tasks', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
}

/** One Activity row — read-only, no controls; browsable rather than pushed.
 *  Quiet rows (healthy maintenance) dim so the problems read first. */
function systemActivityRow(item) {
  const focused = state.systemFocusId && item.id === state.systemFocusId;
  const quiet = systemActivityTier(item) === 'quiet';
  return h('div', {
    class: 'system-row system-activity-row' + (focused ? ' sys-focus' : '') +
      (quiet ? ' system-row-quiet' : ''),
    id: 'sys-act-' + item.id,
  },
    h('div', { class: 'system-row-title' }, item.title),
    item.detail ? h('div', { class: 'system-row-detail' }, item.detail) : null,
    h('div', { class: 'row-meta' },
      relativeTime(item.at),
      item.state ? h('span', { class: 'state' }, systemStateWord(item.state)) : null));
}

/** The collapsed Activity summary label: counts by bucket — failed first
 *  (needs-you and didn't-pass-checks ride alongside as their own entries),
 *  then working, skipped, ran — plus `last run <when>` from the newest row. */
function systemActivitySummary(items) {
  const counts = { failed: 0, 'needs you': 0, 'didn’t pass checks': 0, working: 0, skipped: 0, ran: 0 };
  for (const item of items || []) {
    const word = systemStateWord(item.state);
    if (systemActivityTier(item) === 'problem') {
      if (word === 'Needs You') counts['needs you'] += 1;
      else if (word === 'Didn’t pass checks') counts['didn’t pass checks'] += 1;
      else counts.failed += 1;
    } else if (word === 'Skipped') counts.skipped += 1;
    else if (word === 'Ran') counts.ran += 1;
    else counts.working += 1;
  }
  const bits = [];
  if (counts.failed) bits.push(counts.failed + ' failed');
  if (counts['needs you']) bits.push(counts['needs you'] + ' needs you');
  if (counts['didn’t pass checks']) bits.push(counts['didn’t pass checks'] + ' didn’t pass checks');
  if (counts.working) bits.push(counts.working + ' working');
  if (counts.skipped) bits.push(counts.skipped + ' skipped');
  if (counts.ran) bits.push(counts.ran + ' ran');
  const newest = items && items.length && items[0].at ? relativeTime(items[0].at) : null;
  if (newest) bits.push('last run ' + newest);
  return bits.join(' · ');
}

/** The Activity feed: what the system ran and decided — the infrastructure
 *  audit. Collapsed by default to one summary row; expanded it is the full
 *  row list (problems full-strength, quiet rows dimmed) plus Show less. The
 *  toggle lives in state only — every view entry starts collapsed. */
function systemActivitySection(items) {
  const head = h('div', { class: 'row-head' },
    h('span', { class: 'list-block-title' }, 'What it ran and decided'));
  if (items.length === 0) {
    return h('section', { class: 'list-block' }, head,
      emptyBlock('Nothing yet.', 'What the system runs and decides shows up here.'));
  }
  if (!state.systemActivityOpen) {
    return h('section', { class: 'list-block' }, head,
      h('button', {
        class: 'system-activity-summary', type: 'button',
        onclick: () => { state.systemActivityOpen = true; refreshSystemStatus(); },
      }, systemActivitySummary(items)));
  }
  const showLess = h('button', {
    class: 'system-activity-summary', type: 'button',
    onclick: () => { state.systemActivityOpen = false; refreshSystemStatus(); },
  }, 'Show less');
  return h('section', { class: 'list-block' }, head,
    items.map(systemActivityRow), showLess);
}

/** The Settings section: one tap from the opened surface into the existing
 *  settings view (navigate('settings', id)) — nothing re-implemented here.
 *  Only the built sections render as taps; the six placeholders park under
 *  one quiet row (brief 03, 2026-10-29). */
function systemSettingsSection() {
  const built = SETTINGS_SECTIONS.filter((s) => SETTINGS_BUILT.includes(s.id));
  const unbuiltNames = SETTINGS_SECTIONS.filter((s) => !SETTINGS_BUILT.includes(s.id))
    .map((s) => s.name);
  return h('section', { class: 'list-block' },
    h('div', { class: 'row-head' },
      h('span', { class: 'list-block-title' }, 'Settings')),
    built.map((s) => h('button', {
      class: 'system-settings-row', type: 'button',
      onclick: () => navigate('settings', s.id),
    }, h('span', null, s.name), settingsChevron())),
    h('div', { class: 'system-settings-later meta' }, 'Coming later: ' + unbuiltNames.join(', ')));
}

/** Scroll to (and flash) the row a deep link named. Kept until found — the
 *  activity payload may land a render later than the focus id. */
function applySystemFocus() {
  const id = state.systemFocusId;
  if (!id) return;
  const el = document.getElementById('sys-att-' + id) ||
    document.getElementById('sys-act-' + id);
  if (!el) return;
  if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
  if (el.classList && el.classList.add) el.classList.add('sys-focus');
  state.systemFocusId = null;
}

/**
 * The unified System surface body (old renderSystemBody, 2026-10-29): the
 * three sections in order — Needs attention, then the live status blocks and
 * the audit feed under Activity, then Settings.
 */
function renderSystemBody(status, attention, activity) {
  const body = document.getElementById('system-body');
  if (!body) return;
  // Progressive paint (2026-11-23): each of the three feeds arrives on its own
  // (status can take seconds), so a feed that has not landed yet is null here
  // and its block shows a quiet line instead of holding the whole surface —
  // the Settings block below never waits on any of them.
  const quietBlock = (title, text) => h('section', { class: 'list-block' },
    h('div', { class: 'row-head' }, h('span', { class: 'list-block-title' }, title)),
    h('p', { class: 'meta system-loading', 'aria-live': 'polite' }, text));
  const waitText = state.systemLoadFailed ? 'Couldn’t load this just now. It will try again.' : 'Loading…';
  if (!status) {
    body.replaceChildren(
      attention ? systemAttentionSection(attention) : quietBlock('Needs attention', waitText),
      quietBlock('System status', waitText),
      activity ? systemActivitySection(activity) : quietBlock('What it ran and decided', waitText),
      systemSettingsSection());
    applySystemFocus();
    return;
  }
  const updatedIso = fmtGeneratedAt(status.generated_at);
  const disks = Object.entries(status.system.disks || {}).map(([drive, d]) =>
    statRow(drive + ' disk', d ? fmtBytes(d.used) + ' / ' + fmtBytes(d.total) + ' (' + d.percent.toFixed(0) + '%)' : 'unavailable'));
  const timeChip = updatedIso
    ? h('span', { class: 'time-chip', title: 'Updated ' + relativeTime(updatedIso) }, updatedIcon(11, 'currentColor'), compactAge(updatedIso))
    : null;
  const statsOpen = !!state.systemStatsOpen;
  const statsToggle = h('button', {
    class: 'system-stats-toggle', type: 'button',
    'aria-expanded': statsOpen ? 'true' : 'false',
    onclick: () => {
      state.systemStatsOpen = !state.systemStatsOpen;
      refreshSystemStatus();
    },
  },
    h('span', { class: 'list-block-title' }, 'System status'),
    timeChip,
    settingsChevron());
  const statsRows = [
    statRow('Running', String(status.threads.running_count)),
    statRow('Queued', String(status.threads.queued_count)),
    statRow('Active topics', status.threads.active_topic_count + ' / ' + status.threads.total_topic_count),
    statRow('Live workers', String(status.workers.alive_count)),
    statRow('Concurrency slots', status.workers.slot_used + ' / ' + status.workers.slot_ceiling),
    statRow('CPU', status.system.cpu_percent.toFixed(0) + '% of ' + (status.system.cpu_count || '?') + ' cores'),
    statRow('Memory', fmtBytes(status.system.mem_used) + ' / ' + fmtBytes(status.system.mem_total) + ' (' + status.system.mem_percent.toFixed(0) + '%)'),
    statRow('Assistant memory', fmtBytes(status.assistant_mem_bytes)),
    ...disks,
    statRow('.pa directory', fmtBytes(status.pa_dir_size.bytes) + ' (' + status.pa_dir_size.files + ' files)'),
    statRow('System uptime', fmtUptime(status.system.uptime_secs)),
    statRow('Catch-up loop', status.health.catchup_alive ? 'running' : 'down', status.health.catchup_alive ? null : 'status-problem'),
  ];
  body.replaceChildren(
    attention ? systemAttentionSection(attention) : quietBlock('Needs attention', waitText),
    h('section', { class: 'list-block' },
      statsToggle,
      ...(statsOpen ? statsRows : [])),
    activity ? systemActivitySection(activity) : quietBlock('What it ran and decided', waitText),
    systemSettingsSection());
  applySystemFocus();
}

/** The three System feeds as last received (null = not landed yet). Kept
 *  across visits so a reopen paints the last known state at once, then fills. */
const systemFeeds = { status: null, attention: null, activity: null };
/** One request per feed at a time: a slow feed must not stack a new request
 *  on every 3 s tick (that filled the browser's connection pool and starved
 *  the Settings requests behind it, 2026-11-23). */
const systemFeedBusy = { status: false, attention: false, activity: false };
/** Per-feed request token: bumped by every request AND by doSignOut. A response
 *  whose token is no longer current (an abandoned hung request, or one that
 *  outlived a sign-out) is dropped, so it can neither overwrite a newer answer
 *  nor repopulate the feeds with the previous account's data. */
const systemFeedSeq = { status: 0, attention: 0, activity: 0 };
/** A feed request that has not settled in this long is abandoned: its busy
 *  flag clears so the next poll tick can retry (a hung api() must not pin a
 *  feed on "Loading…" for good). */
const SYSTEM_FEED_TIMEOUT_MS = 20000;

function paintSystemFeeds() {
  if (state.view !== 'system') return;
  renderSystemBody(systemFeeds.status, systemFeeds.attention, systemFeeds.activity);
}

async function refreshSystemFeed(kind, field) {
  if (systemFeedBusy[kind]) return;
  systemFeedBusy[kind] = true;
  const token = ++systemFeedSeq[kind];
  const current = () => systemFeedSeq[kind] === token;
  const abandon = setTimeout(() => { if (current()) systemFeedBusy[kind] = false; }, SYSTEM_FEED_TIMEOUT_MS);
  try {
    const body = await api('/system/' + kind);
    if (!current()) return;
    // `partial: true` = the server's registry read overran its budget, so a
    // real failure may be hiding: NOT YET LOADED, never the all-clear. Keep
    // whatever this feed last held (null = the quiet Loading… line); the next
    // 3 s tick asks again.
    if (!(body && body.partial === true)) systemFeeds[kind] = body[field];
    state.systemLoadFailed = false;
  } catch (e) {
    if (!current()) return;
    if (e && (e.status === 401 || e.status === 0)) return;
    if (systemFeeds[kind] === null) state.systemLoadFailed = true;
  } finally {
    clearTimeout(abandon);
    if (current()) systemFeedBusy[kind] = false;
  }
  paintSystemFeeds();
}

async function refreshSystemStatus() {
  if (state.view !== 'system') return;
  paintSystemFeeds(); // whatever is known right now, before any network
  await Promise.all([
    refreshSystemFeed('status', 'status'),
    refreshSystemFeed('attention', 'attention'),
    refreshSystemFeed('activity', 'activity'),
  ]);
}

/** Throttle for the topbar badge refresh — at most every 12 s, skipped while
 *  the System surface itself is open (its 3 s poll refreshes the badge) and
 *  while offline. */
let sysBadgeLastMs = 0;
async function maybeRefreshSystemBadge() {
  if (state.view === 'system' || state.offline) return;
  const now = Date.now();
  if (now - sysBadgeLastMs < 12000) return;
  sysBadgeLastMs = now;
  try {
    const body = await api('/system/attention');
    if (body && body.partial === true) return; // not yet known: never zero the badge from it
    state.systemAttention = Array.isArray(body.attention) ? body.attention : [];
    updateSystemBadge();
    maybeNotifySystem(state.systemAttention);
  } catch (e) {
    if (e && (e.status === 401 || e.status === 0)) return;
    // best-effort — a failed badge fetch never disturbs the poll loop
  }
}

/** Patch the badge in place between full renders (the topbar is rebuilt from
 *  state.systemAttention on every render; this keeps it honest between them). */
function updateSystemBadge() {
  const el = document.getElementById('system-badge');
  if (!el) return;
  const n = (state.systemAttention || []).length;
  el.textContent = n > 99 ? '99+' : String(n);
  el.hidden = n === 0;
}

// --- Infrastructure notifications (exception, not every run) ---------------

/** attention item id -> seen (const Map, clear-and-refill — the notifSeen
 *  rule; never reassigned). Bookkeeping only. */
const sysNotifSeen = new Map();
let sysNotifFirstScan = true;

/**
 * Diff the attention list and fire ONLY on items not seen before. Every item
 * in the attention list is an exception by construction (the server derivation
 * emits failures only), so a failing infrastructure run ALWAYS raises a
 * notification and a healthy run NEVER does — same run kind, different
 * outcome, different result. That pair is the point.
 *
 * A notification is a POINTER, not a turn: it deep-links to its row in this
 * surface's Activity section (#sys=<id>) and never enters a conversation,
 * never counts as a turn, and is never injected or distilled — the whole
 * reason infrastructure stopped publishing to conversations is that this
 * distinction must hold.
 */
function maybeNotifySystem(items) {
  const ids = new Set((items || []).map((it) => it.id));
  if (!sysNotifFirstScan && notificationsOn() && document.hidden) {
    for (const it of items || []) {
      if (sysNotifSeen.has(it.id)) continue;
      showNotif(it.title, it.detail || 'Open System for details.',
        'pa-sys-' + it.id, './#sys=' + encodeURIComponent(it.id));
    }
  }
  sysNotifFirstScan = false;
  sysNotifSeen.clear();
  for (const id of ids) sysNotifSeen.set(id, true);
}

// ---------------------------------------------------------------------------
// Triage view (E12)
// ---------------------------------------------------------------------------

function showTriage() {
  state.view = 'triage';
  state.conversationId = null;
  state.conversation = null;
  state.signature = '';
  state.listSignature = '';
  const rows = h('div', { class: 'rows', id: 'triage-rows', 'aria-live': 'polite' });
  viewRoot().replaceChildren(
    h('div', null,
      backBar('Not placed yet', 'All answers', () => history.back()),
      h('div', { id: 'triage-notice-slot', 'aria-live': 'polite' }),
      h('div', { class: 'summary' },
        h('p', { class: 'empty-hint' },
          'These are still finding their conversation. They move on their own once it is clear where they belong.')),
      rows,
      recordFooter(null),
    ));
  renderTriageBody();
  refreshConversations();
  startPolling();
  if (state.offline) showNotice('You appear to be offline — showing the last known state.');
  focusViewHeading();
}

function renderTriageBody() {
  const rows = document.getElementById('triage-rows');
  if (!rows) return;
  const unplaced = state.conversations.filter(isUnplaced);
  if (unplaced.length === 0) {
    rows.replaceChildren(emptyBlock('Nothing yet.', 'Tap the circle below and say what you need.'));
    return;
  }
  rows.replaceChildren(...unplaced.map(triageRow));
}

function triageRow(conv) {
  const isSilent = conv.state === 'transcribe_failed';
  const toneClass = isSilent ? 'tone-faint' : 'tone-dim';
  const said = isSilent
    ? 'The recording came through silent. Type it instead, or record it again.'
    : conv.request_text;
  const word = stateWord(conv.state);
  // UI redesign phase 3 (WP-B): the triage row now wears the phase-1 list-row
  // anatomy — the spine carries the pre-attentive state, the status word is
  // demoted into the ONE meta line (aligned to the 22px text column), and the
  // said text becomes the row title. Silent rows keep their failure ring
  // (.row-wrap.row-failed) enclosing the resolution actions.
  const spine = conv.state === 'transcribing' ? ' row-spine-run'
    : (conv.state === 'received' || conv.state === 'transcribe_failed') ? ' row-spine-wait'
    : '';
  const metaLine = h('div', { class: 'row-meta' },
    h('span', {}, relativeTime(conv.updated_at)),
    h('span', { class: 'state' + (isSilent ? ' status-problem' : '') }, word.text));
  const body = h('div', { class: 'row-said' }, sourceMark(conv, 14, 'currentColor', 3, toneClass),
    h('div', { class: 'row-title clamp2' }, said));

  let trailing = null;
  if (conv.state === 'received' || conv.state === 'transcribing') {
    trailing = h('div', { class: 'turn-assistant' }, h('p', { class: 'meta' }, 'Starting its own conversation'));
  } else if (isSilent) {
    trailing = h('div', { class: 'turn-assistant' },
      h('div', { class: 'act-row' },
        h('button', {
          class: 'act act-quiet icon-btn', type: 'button',
          'aria-label': 'Type it', title: 'Type it',
          onclick: (ev) => { ev.stopPropagation(); openComposer({ continuesTaskId: conv.latest_task_id, conv }); },
        }, keyboardIcon(18, 'currentColor')),
        h('button', {
          class: 'act act-quiet icon-btn', type: 'button',
          'aria-label': 'Record again', title: 'Record again',
          onclick: (ev) => { ev.stopPropagation(); startReplyCapture(conv); },
        }, micMark(18, 'currentColor', 0))));
  }

  const tapArea = h('button', {
    class: 'row' + spine, type: 'button',
    onclick: () => navigate('conversation', conv.conversation_id),
  }, body, metaLine);
  if (isSilent) return h('div', { class: 'row-wrap row-failed' }, tapArea, trailing);
  return trailing ? h('div', null, tapArea, trailing) : tapArea;
}

// ---------------------------------------------------------------------------
// Archive view — every conversation, paged from offset 0 with server-side
// search. Static by design: it renders ledger history that barely moves, so
// it loads on entry, on search submit, and on Load more — no poll, no SSE.
// ---------------------------------------------------------------------------

/** The archive view's search box: a .field text input plus a quiet
 *  submit/clear pair. Submitting sets state.archive.q and re-pages;
 *  clearing restores the unfiltered list. */
function archiveSearchBox() {
  const input = h('input', {
    id: 'archive-search-input',
    class: 'field',
    type: 'search',
    placeholder: 'Search conversations',
    value: state.archive?.q ?? '',
    onkeydown: (ev) => {
      if (ev.key === 'Enter') submitArchiveSearch(input.value);
    },
  });
  const submitBtn = h('button', {
    class: 'act act-primary', type: 'button',
    onclick: () => submitArchiveSearch(input.value),
  }, 'Search');
  const clearBtn = h('button', {
    class: 'act act-quiet', type: 'button',
    onclick: () => {
      input.value = '';
      clearArchiveSearch();
    },
  }, 'Clear');
  return h('div', { class: 'archive-search' }, input, h('div', { class: 'act-row' }, submitBtn, clearBtn));
}

function submitArchiveSearch(value) {
  const trimmed = (value || '').trim();
  if (!state.archive) return;
  state.archive.q = trimmed.length > 0 ? trimmed : null;
  state.archive.rows = [];
  state.archive.total = 0;
  state.archive.loading = true;
  state.archive.error = null;
  loadArchivePage();
}

function clearArchiveSearch() {
  if (!state.archive) return;
  state.archive.q = null;
  state.archive.rows = [];
  state.archive.total = 0;
  state.archive.loading = true;
  state.archive.error = null;
  loadArchivePage();
}

function showArchive() {
  state.view = 'archive';
  state.conversationId = null;
  state.conversation = null;
  state.signature = '';
  // The archive pages the WHOLE tenant from offset 0,
  // not just the overflow past the 100-row fetch clamp.
  state.archive = { rows: [], total: 0, loading: true, error: null, q: null };
  const rows = h('div', { class: 'rows', id: 'archive-rows' });
  viewRoot().replaceChildren(
    h('div', null,
      backBar('Older conversations', 'All answers', () => history.back()),
      h('div', { id: 'archive-notice-slot', 'aria-live': 'polite' }),
      viewSwitch('older'),
      archiveSearchBox(),
      rows));
  if (typeof listPlaceArm === 'function') listPlaceArm('archive');
  loadArchivePage();
  if (state.offline) showNotice('You appear to be offline — showing the last known state.');
  focusViewHeading();
}

/** Fetches the next archive page (or the first, after a reset/search) and
 *  re-renders. Guarded by state.view — a fast back navigation abandons the
 *  result instead of writing into a gone DOM. */
async function loadArchivePage() {
  const archive = state.archive;
  if (!archive || state.view !== 'archive') return;
  archive.loading = true;
  archive.error = null;
  // A first page (new search, clear, retry) drops the previous query's note hits before its loading paint.
  if (archive.rows.length === 0) archive.noteHits = null;
  renderArchiveBody();
  try {
    const offset = archive.rows.length;
    let path = '/conversations?limit=' + ARCHIVE_PAGE_SIZE + '&offset=' + offset;
    if (archive.q) path += '&q=' + encodeURIComponent(archive.q);
    // Notes search (2026-12-02): the first page of a search also asks which NOTES match; an error there
    // never touches the conversation results.
    const noteQ = archive.q;
    let notesReq = null;
    if (offset === 0 && noteQ) {
      notesReq = api('/notes?q=' + encodeURIComponent(noteQ) + '&limit=20')
        .then((r) => (Array.isArray(r && r.results) ? r.results : []), () => []);
    }
    const body = await api(path);
    if (state.view !== 'archive' || state.archive !== archive) return;
    if (notesReq) {
      const hits = await notesReq;
      if (state.view !== 'archive' || state.archive !== archive || archive.q !== noteQ) return;
      archive.noteHits = hits;
    }
    const page = Array.isArray(body.conversations) ? body.conversations : [];
    // Offset paging over live data: a conversation updated since the last
    // page can appear twice — first-wins keeps rows unique.
    const seen = new Set(archive.rows.map((c) => c.conversation_id));
    for (const c of page) if (!seen.has(c.conversation_id)) { archive.rows.push(c); seen.add(c.conversation_id); }
    if (Number.isInteger(body.total)) archive.total = body.total;
    archive.loading = false;
    renderArchiveBody();
  } catch (e) {
    if (e.status === 401 || e.status === 0) return;
    if (state.view !== 'archive' || state.archive !== archive) return;
    archive.loading = false;
    archive.error = e.message || 'load failed';
    renderArchiveBody();
  }
}

/** The archive month-group's change-detection key ('YYYY-MM' from an updated_at
 *  ISO string) or null when the date is invalid — never throws into render.
 *  Module-local and pure: whole-app vm sandboxes eval app.js. */
function archiveMonthKey(iso) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

/** The archive month header's human label ('October 2026') or null when the
 *  date is invalid (header skipped). Module-local and pure. */
function archiveMonthLabel(iso) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function renderArchiveBody() {
  const el = document.getElementById('archive-rows');
  if (!el || !state.archive) return;
  const archive = state.archive;
  const nodes = [];
  // Notes whose text matches the search sit above the conversation rows (its own renderer).
  if (archive.q && archive.noteHits && archive.noteHits.length) {
    nodes.push(h('div', { class: 'archive-notes-head' }, 'In notes'),
      ...notesSearchResults(archive.noteHits, { clamp: true }));
  }
  let lastMonthKey = null;
  for (const conv of archive.rows) {
    const key = archiveMonthKey(conv.updated_at);
    if (key !== null && key !== lastMonthKey) {
      const label = archiveMonthLabel(conv.updated_at);
      if (label) { nodes.push(h('div', { class: 'archive-month' }, label)); lastMonthKey = key; }
    }
    nodes.push(conversationRow(conv));
  }
  if (archive.error) {
    nodes.push(h('div', { class: 'widget' },
      h('p', { class: 'meta' }, 'Could not load: ' + archive.error),
      h('div', { class: 'act-row' },
        h('button', { class: 'act act-quiet', type: 'button', onclick: () => loadArchivePage() }, 'Try again'))));
  } else if (archive.loading) {
    nodes.push(h('p', { class: 'meta', 'aria-live': 'polite' }, 'Loading…'));
  } else if (archive.rows.length === 0) {
    // Empty: either no conversations at all, or no search matches.
    if (archive.q && nodes.length) {
      el.replaceChildren(...nodes);
    } else if (archive.q) {
      el.replaceChildren(emptyBlock('Nothing matches.', 'Try different words.'));
    } else {
      el.replaceChildren(emptyBlock('Nothing here yet.', 'Conversations will collect here as they happen.'));
    }
    return;
  }
  const remaining = archive.total - archive.rows.length;
  if (!archive.error && !archive.loading && remaining > 0) {
    nodes.push(listDisclosureRow(
      'Load more · ' + remaining + ' more',
      'Load ' + Math.min(ARCHIVE_PAGE_SIZE, remaining) + ' more conversations',
      // No scroll: rows append below the tap point and the disclosure stays
      // where the finger left it — scrollIntoView used to jump the whole
      // list container back to the viewport top on every page.
      () => { loadArchivePage(); }));
  } else if (!archive.error && !archive.loading && archive.rows.length > 0) {
    nodes.push(h('p', { class: 'meta' }, 'That’s everything.'));
  }
  el.replaceChildren(...nodes);
}

// ---------------------------------------------------------------------------
// Knowledge-base view (vi-19787afc4b2e) — everything the app has learned,
// from GET /api/v1/kb: per-topic brains plus the ecosystem knowledge domains,
// already parsed human-shaped server-side (chrome stripped). Two groups of
// collapsible cards in the recap idiom; loaded once per app session (the
// book button re-loads while the view is open).
// ---------------------------------------------------------------------------

// Card open/closed state for the kb view, keyed '<group>:<doc id>' — module
// state like state.expanded: persists across re-renders, resets only
// by an app reload. Cards start collapsed (60 topics × 20 domains would
// otherwise render a wall).
const kbCardOpen = new Set();

function showKb() {
  state.view = 'kb';
  state.conversationId = null;
  state.conversation = null;
  state.signature = '';
  const rows = h('div', { class: 'rows', id: 'kb-rows', 'aria-live': 'polite' });
  viewRoot().replaceChildren(
    h('div', null,
      backBar('Knowledge base', 'All answers', () => history.back()),
      h('div', { id: 'kb-notice-slot', 'aria-live': 'polite' }),
      rows));
  if (state.kb) renderKbBody();
  else loadKb();
  if (state.offline) showNotice('You appear to be offline — showing the last known state.');
  focusViewHeading();
}

/** Loads GET /kb once per app session; `force` (the book button pressed
 *  while already on the view) refetches. Errors render inside the view with
 *  a retry — the empty/error states are the view's own, not notices. */
async function loadKb(force) {
  const el = document.getElementById('kb-rows');
  if (!el || state.view !== 'kb') return;
  if (state.kb && !force && !state.kbError) { renderKbBody(); return; }
  el.replaceChildren(h('p', { class: 'meta', 'aria-live': 'polite' }, 'Loading…'));
  try {
    const body = await api('/kb');
    if (state.view !== 'kb') return;
    state.kb = body && body.kb ? body.kb : { topics: [], domains: [] };
    state.kbError = null;
    renderKbBody();
  } catch (e) {
    if (e.status === 401 || e.status === 0) return;
    if (state.view !== 'kb') return;
    state.kbError = e.message || 'load failed';
    el.replaceChildren(h('div', { class: 'widget' },
      h('p', { class: 'meta' }, 'Could not load the knowledge base: ' + state.kbError),
      h('div', { class: 'act-row' },
        h('button', { class: 'act act-quiet', type: 'button', onclick: () => loadKb(true) }, 'Try again'))));
  }
}

function renderKbBody() {
  const el = document.getElementById('kb-rows');
  if (!el || !state.kb) return;
  const topics = Array.isArray(state.kb.topics) ? state.kb.topics : [];
  const domains = Array.isArray(state.kb.domains) ? state.kb.domains : [];
  if (topics.length === 0 && domains.length === 0) {
    el.replaceChildren(emptyBlock('Nothing yet.', 'Everything the app learns from your conversations collects here.'));
    return;
  }
  const groups = [];
  if (topics.length) groups.push(kbGroup('topics', 'Topics', topics));
  if (domains.length) groups.push(kbGroup('domains', 'Knowledge base', domains));
  el.replaceChildren(...groups);
}

/** One titled group of kb cards — a static heading (the cards inside are
 *  the collapsible part), in the list-block title vocabulary. */
function kbGroup(key, title, docs) {
  return h('section', { class: 'list-block kb-group' },
    h('div', { class: 'row-head' },
      h('span', { class: 'list-block-title' }, title),
      h('span', { class: 'list-block-count' }, String(docs.length))),
    ...docs.map((doc) => kbDocCard(key, doc)));
}

/** One knowledge-base document as a collapsible recap-idiom card: header
 *  carries the title and one-line summary; expanding reveals the document's
 *  sections in the app's inline formatting. */
function kbDocCard(groupKey, doc) {
  const key = groupKey + ':' + doc.id;
  const isOpen = kbCardOpen.has(key);
  const header = h('button', {
    class: 'kb-card-header', type: 'button',
    'aria-expanded': isOpen ? 'true' : 'false',
    'aria-label': (isOpen ? 'Collapse ' : 'Expand ') + doc.title,
    onclick: () => {
      const nowOpen = !kbCardOpen.has(key);
      if (nowOpen) kbCardOpen.add(key); else kbCardOpen.delete(key);
      header.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
      body.hidden = !nowOpen;
    },
  },
    h('span', { class: 'kb-card-lead' },
      chevron(14, 'currentColor', 'M9 6l6 6-6 6', 'kb-card-chevron tone-dim'),
      h('span', { class: 'kb-card-summary' },
        h('span', { class: 'kb-card-title clamp1' }, doc.title),
        doc.summary ? h('span', { class: 'kb-card-sub clamp1' }, doc.summary) : null)));
  const sections = (doc.sections || []).map((section) => h('div', { class: 'kb-section' },
    section.heading ? h('p', { class: 'kb-section-heading' }, section.heading) : null,
    ...kbSectionNodes(section)));
  const body = h('div', { class: 'kb-card-body', hidden: !isOpen }, ...sections);
  return h('div', { class: 'kb-card' }, header, body);
}

/** One section's stored markdown lines, human-rendered: consecutive dash
 *  bullets group into a real list, everything else renders with the app's
 *  inline formatting (bold, emphasis, links). The server already dropped
 *  agent chrome, so no stripping happens here. */
function kbSectionNodes(section) {
  const nodes = [];
  let list = null;
  const flush = () => { if (list) { nodes.push(list); list = null; } };
  for (const line of section.lines || []) {
    if (/^\s*[-*]\s+/.test(line)) {
      if (!list) list = h('ul', { class: 'kb-list' });
      list.append(h('li', { class: 'kb-line' }, parseInlineText(line.replace(/^\s*[-*]\s+/, ''))));
    } else {
      flush();
      nodes.push(h('p', { class: 'kb-line' }, renderLines(line)));
    }
  }
  flush();
  return nodes;
}

// ---------------------------------------------------------------------------
// Settings & Models view (WP3, 2026-10-24)
// ---------------------------------------------------------------------------

const SETTINGS_SECTIONS = [
  { id: 'models', name: 'Models' },
  { id: 'passwords', name: 'Passwords' },
  { id: 'voice', name: 'Voice' },
  { id: 'notifications', name: 'Notifications' },
  { id: 'connections', name: 'Connections' },
  { id: 'data', name: 'Data' },
  { id: 'assistant', name: 'Assistant' },
  { id: 'about', name: 'About' },
  { id: 'health', name: 'Health' },
];

/** The sections that actually work — everything else is parked under one
 *  quiet "Coming later" row in both lists (brief 03, 2026-10-29). */
const SETTINGS_BUILT = ['models', 'passwords', 'health', 'about'];

function settingsSectionName(id) {
  const s = SETTINGS_SECTIONS.find((x) => x.id === id);
  return s ? s.name : 'Settings';
}

// Quota-window reset label (v218): a same-day reset keeps the existing
// toLocaleTimeString form; tomorrow reads "tomorrow HH:MM", 2-6 days out the
// short weekday ("Tue HH:MM"), 7+ days "D MMM HH:MM" — day part fixed English
// so it reads like the server's "— resets" detail. Day difference is
// calendar-day (start-of-day), never 24h blocks: a reset 30h away at 23:30 is
// tomorrow, not "+1 day". Falsy/unreadable input adapts to null.
function resetClockLabel(iso) {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const hhmm = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(at) - startOfDay(new Date())) / 86400000);
  if (days <= 0) return hhmm;
  if (days === 1) return 'tomorrow ' + hhmm;
  if (days < 7) return at.toLocaleDateString('en', { weekday: 'short' }) + ' ' + hhmm;
  const parts = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short' }).formatToParts(at);
  const dd = (parts.find((p) => p.type === 'day') || {}).value;
  const mon = (parts.find((p) => p.type === 'month') || {}).value;
  return (dd && mon ? dd + ' ' + mon : at.toLocaleDateString('en', { day: 'numeric', month: 'short' })) + ' ' + hhmm;
}

/**
 * The plain reason line for a per-model bench limit: the server's
 * classification word ("usage-limit-session") becomes the same wording the
 * pane already uses ("usage limit"); anything unrecognized falls back to the
 * record's own reason, then a plain "limited".
 */
function benchLimitReason(b) {
  const c = String((b && b.classification) || '').toLowerCase();
  if (c.indexOf('usage-limit') !== -1) return 'usage limit';
  if (c.indexOf('quota') !== -1) return 'out of quota';
  if (c.indexOf('rate') !== -1) return 'rate limit';
  if (c.indexOf('auth') !== -1) return 'needs a sign-in refresh';
  const r = b && b.reason ? String(b.reason) : '';
  return r.length > 0 ? r : 'limited';
}

/**
 * Transform the real server snapshot (body.workers) into the display-shaped
 * CLI array consumed by the renderers. All fields the renderers read are
 * adapted here so that the server contract can evolve without touching
 * every settings UI element.
 */
function adaptSettingsSnapshot(body) {
  // Body may be the server response: { ok, generated_at, summary, workers } or the
  // raw workers array (the new PATCH adopts a real snapshot via this adapter).
  const workers = Array.isArray(body) ? body : (body?.workers ?? []);

  return workers.map(worker => {
    // Basic fields
    const id = worker.id;
    const name = worker.name;
    const enabled = worker.enabled;

    // Status chip mapping
    const statusKind = worker.status?.kind || 'ready';
    const statusClass =
      statusKind === 'ready' ? 'ok' :
      statusKind === 'cooling' ? 'cooling' :
      statusKind === 'manual-only' ? 'manual' :
      statusKind === 'out-of-quota' || statusKind === 'weekly-limit' ? 'cooling' :
      'ok';

    const statusText = worker.status?.label || '';
    // A ready worker can still carry a one-line explanation (a merged provider
    // whose claude/gpt family is spent while the gemini family has room).
    const statusDetail = statusKind === 'ready' ? (worker.status?.detail || null) : null;

    // Cooling time display (relative, client-side)
    let cooling = null;
    if (worker.cooldown) {
      const mins = Math.max(0, Math.round((Date.parse(worker.cooldown.until) - Date.now()) / 60000));
      if (mins > 0) {
        cooling = mins <= 90 ? mins + 'm' : Math.round(mins / 60) + 'h';
      }
    }

    // Limited info — until renders through resetClockLabel (v226): local clock
    // text ("tomorrow 05:30", "Tue 12:16"), never the raw UTC ISO the server
    // sends; relativeTime here read as "just now" for a FUTURE limit.
    let limited = null;
    if (worker.cooldown) {
      limited = {
        until: resetClockLabel(worker.cooldown.until),
        reason: worker.cooldown.reason
      };
    }

    // Per-model bench limits (v229): each entry is one model of this
    // assistant that is individually limited. The until goes through the same
    // local-clock rule; the reason line is computed here so the pane's meta
    // block needs no new collaborators.
    const benches = (Array.isArray(worker.benches) ? worker.benches : []).map(b => ({
      model: b.model,
      until: resetClockLabel(b.until),
      reason: benchLimitReason(b)
    }));

    // Quota info (drives the existing "reports no quota" branch)
    let quota = null;
    if (worker.quota?.available) {
      quota = {
        at: relativeTime(worker.quota.measured_at),
        stale: worker.quota.stale,
        windows: worker.quota.windows.map(w => ({
          label: w.label,
          pct: w.used_pct,
          resets: resetClockLabel(w.resets_at),
          pool: w.pool || null,
          // 'paid' = only this assistant's paid models draw on the window
          // (devin's plan usage); its free models keep running when it is spent.
          scope: w.scope === 'paid' ? 'paid' : null
        }))
      };
    }

    // Cost info (append unpriced runs to the existing list-price footnote when present)
    let cost = null;
    if (worker.cost) {
      const estUsd = worker.cost.est_usd ?? 0;
      const tokens = worker.cost.tokens >= 1000000 ? (worker.cost.tokens / 1000000).toFixed(1) + 'M' :
                     worker.cost.tokens >= 1024 ? (worker.cost.tokens / 1024).toFixed(1) + 'K' :
                     String(worker.cost.tokens);
      const runs = worker.cost.runs ?? 0;
      cost = {
        usd: estUsd,
        tokens: tokens,
        runs: runs,
        unpriced_runs: worker.cost.unpriced_runs ?? 0
      };
    }

    // Price summary from the per-CLI price field
    const price_summary = worker.price?.input !== undefined ? {
      input: worker.price.input,
      output: worker.price.output,
      cache_read: worker.price.cache_read ?? null,
      models: worker.price.models ?? 0,
      models_total: worker.price.models_total ?? 0
    } : null;

    // The raw models_note narration never renders (phone redesign, 2026-10-26)
    // — the expanded list IS the declaration. The meta line carries the live
    // model count instead; models the current-lineup catalog omits are retired.
    const models = (worker.models || []).map(model => ({
      id: model.id,
      name: model.label || model.id,
      def: model.is_default,
      limited: model.limited_until ? resetClockLabel(model.limited_until) : null,
      limitedUntil: model.limited_until || null,
      free: model.free,
      // The model's OWN stated rate (devin states one per model-effort
      // variant): [input, output] USD per million tokens, the shape the price
      // helpers below read. null when the catalog states none — never invented.
      price: model.price && typeof model.price.input === 'number' && typeof model.price.output === 'number'
        ? [model.price.input, model.price.output] : null,
      costTier: typeof model.cost_tier === 'string' && model.cost_tier ? model.cost_tier : null,
      enabled: model.enabled,
      // Picker reachability (prompt-model-steering WP3, 2026-12-06): absent
      // on a stale pre-WP3 cached snapshot ⇒ selectable (fail-open — the
      // sheet's own retired/enabled checks still gate).
      selectable: model.selectable !== false,
      key: model.key,
      // toggle_keys folds context variants/aliases onto the visible row — one
      // toggle PATCHes every folded key (brief 03).
      keys: model.toggle_keys || [model.key],
      family: model.family || null,
      retired: !!(model.retired || model.deprecated)
    })) || [];
    const liveModels = models.filter(m => !m.retired);
    const modelCount = typeof worker.models_total === 'number'
      ? worker.models_total
      : liveModels.length;
    const usesOwnDefault = models.length === 0;

    return {
      id,
      name,
      enabled,
      // Picker reachability (prompt-model-steering WP3, 2026-12-06): a
      // manual_only worker IS selectable; only a prefs-disabled one is not.
      // Absent on a stale pre-WP3 cache ⇒ selectable (fail-open).
      selectable: worker.selectable !== false && enabled !== false,
      modelCount,
      usesOwnDefault,
      status: statusClass,
      // The raw status kind + the effort vocabulary, carried for the model
      // picker (operator model select, 2026-11-13): the sheet marks a worker
      // whose kind is not 'ready' (never excludes) and reads level-3 options
      // from `efforts` — [] = only Auto exists there.
      statusKind,
      efforts: Array.isArray(worker.efforts) ? worker.efforts.map(String) : [],
      statusText,
      statusDetail,
      cooling,
      limited,
      benches,
      quota,
      cost,
      price_summary,
      models
    };
  });
}

/**
 * The Settings view: adaptive master-detail layout (DESIGN-v4-adaptive.md).
 *  - Desktop (>=1024px): persistent 232px rail + max-860px pane in a grid.
 *  - Phone (<1024px): full-width index (rail), tap a section drills into the
 *    full-width pane with a "← Settings" back button.
 * `section` is the rail id — 'index' for the section list, 'models' for Models,
 * etc. Falls back to 'index' for unknown ids.
 */
function showSettings(section) {
  state.view = 'settings';
  state.conversationId = null;
  state.conversation = null;
  state.signature = '';
  state.settingsSubview = section || 'index';
  stopPolling();
  stopLiveWatch();
  disconnectStream();
  stopAllAudio();

  if (isSplitViewport()) {
    viewRoot().replaceChildren(
      h('div', null,
        backBar('Settings', 'All answers', () => history.back(), settingsRightSlot()),
        settingsShell(state.settingsSubview)));
  } else {
    viewRoot().replaceChildren(
      h('div', null,
        backBar(
          state.settingsSubview === 'index' ? 'Settings' : 'Settings › ' + settingsSectionName(state.settingsSubview),
          state.settingsSubview === 'index' ? 'All answers' : 'Settings',
          () => {
            if (state.settingsSubview !== 'index' && !isSplitViewport()) {
              if (state.settingsSubview === 'models') settingsResetFacets();
              state.settingsSubview = 'index';
              settingsShell('index');
            } else {
              history.back();
            }
          },
          settingsRightSlot()),
        settingsShell(state.settingsSubview)));
  }

  if (state.settingsModels) renderSettingsBody();
  else loadSettings();
  // Section switches kept the stale scroll offset on phone (design review
  // 2026-10-29): a fresh section starts at the top. Desktop split keeps its
  // own scroll — untouched.
  if (!isSplitViewport()) {
    window.scrollTo(0, 0);
    if (typeof listPlaceArm === 'function') listPlaceArm('settings'); // back to Settings: where it was left
  }
  if (state.offline) showNotice('You appear to be offline — showing the last known state.');
  focusViewHeading();
}

/** The right-slot of the settings topbar: a "Turn everything on" ghost button
 *  that appears only when something is switched off. Uses a real <button> so
 *  the existing .act-row / .topbar-btn styling applies without new classes. */
function settingsRightSlot() {
  if (!state.settingsModels) return topNavActions(0); // carries the profile chip itself
  // The profile chip rides every settings view, models cached or not.
  const chip = profileChip();
  const anyOff = settingsAnyOff();
  // The bulk enable is a Models/index action — inside Health (or any other
  // section) it is noise (design review 2026-10-29). Refresh stays everywhere.
  const bulkAllowed = state.settingsSubview === 'index' || state.settingsSubview === 'models';
  return h('div', { class: 'topbar-actions' },
    chip,
    anyOff && bulkAllowed
      ? h('button', {
        class: 'act act-quiet', type: 'button',
        title: 'Turn everything on',
        onclick: settingsResetAll,
      }, 'Turn everything on')
      : null,
    h('button', {
      class: 'topbar-btn', type: 'button',
      'aria-label': state.settingsError ? 'Retry' : 'Refresh',
      title: state.settingsError ? 'Retry loading settings' : 'Refresh settings',
      onclick: () => loadSettings(true),
    }, reloadIcon(16, 'currentColor')));
}

/** A refresh/retry glyph — two arrows forming a circle. */
function reloadIcon(size, tone) {
  return strokeIcon(size, tone, [
    'M3 12a9 9 0 0 1 15-6.7 5.5 5.5 0 0 1 3.5 5.2v1.2a.5.5 0 0 1-.5.5h-3a.5.5 0 0 1-.5-.5V9.5',
    'M21 12a9 9 0 0 1-15 6.7 5.5 5.5 0 0 1-3.5-5.2v-1.2a.5.5 0 0 1 .5-.5h3a.5.5 0 0 1 .5.5V14.5',
  ]);
}

/** The adaptive shell container: on desktop a grid of rail + pane; on phone
 *  the rail OR the pane based on state.settingsSubview. Re-renders in place
 *  so the topbar stays put. */
function settingsShell(section) {
  const root = viewRoot();
  const existing = root.querySelector('.settings-shell');
  if (existing) existing.remove();
  const shell = h('div', { class: 'settings-shell' },
    settingsRail(section),
    settingsPane(section));
  root.appendChild(shell);
  return shell;
}

/** LEFT RAIL: the settings sections. Only the built ones (Models, Health)
 *  render as taps — the six placeholders park under ONE quiet trailing row
 *  (brief 03, 2026-10-29). On phone, a built section drills down (sets
 *  settingsSubview + re-renders the shell); on desktop it swaps the pane. */
function settingsRail(section) {
  const built = SETTINGS_SECTIONS.filter((s) => SETTINGS_BUILT.includes(s.id));
  const unbuiltNames = SETTINGS_SECTIONS.filter((s) => !SETTINGS_BUILT.includes(s.id))
    .map((s) => s.name);
  const items = built.map((s) => {
    const active = s.id === section;
    return h('button', {
      class: 'settings-rail-item',
      type: 'button',
      'aria-current': active ? 'true' : null,
      title: s.name + ' settings',
      onclick: () => {
        if (state.settingsSubview === 'models' && s.id !== 'models') settingsResetFacets();
        if (isSplitViewport()) {
          state.settingsSubview = s.id;
          const pane = document.querySelector('.settings-pane');
          if (pane) pane.replaceChildren(settingsPaneContent(s.id));
        } else {
          state.settingsSubview = s.id;
          settingsShell(s.id);
        }
      },
    },
      h('span', { class: 'settings-rail-name' }, s.name),
      s.id === 'models'
        ? h('span', { class: 'settings-rail-count' }, settingsCountLabel())
        : null);
  });
  const laterRow = h('div', {
    class: 'settings-rail-soon settings-rail-later meta',
  }, 'Coming later: ' + unbuiltNames.join(', '));
  return h('nav', { class: 'settings-rail', 'aria-label': 'Settings sections' },
    ...items, laterRow);
}

/** The count label shown next to Models in the rail ("2 of 3 on"). */
function settingsCountLabel() {
  if (!state.settingsModels) return '—';
  const clis = state.settingsModels;
  const on = clis.filter((c) => settingsCliEnabled(c)).length;
  return on + ' of ' + clis.length + ' on';
}

function settingsCliEnabled(c) {
  return c.enabled !== false;
}

function settingsModelEnabled(c, m) {
  if (!settingsCliEnabled(c)) return false;
  return m.enabled !== false;
}

/** True when any CLI or model is switched off. */
function settingsAnyOff() {
  if (!state.settingsModels) return false;
  return state.settingsModels.some((c) => !settingsCliEnabled(c) ||
    c.models.some((m) => !settingsModelEnabled(c, m)));
}

/** RIGHT PANE: renders the Models page, or a coming-soon stub for other sections. */
function settingsPane(section) {
  passwordsHideAll(); // a section change always wipes any shown password
  return h('div', { class: 'settings-pane' },
    section === 'index' || section === 'models'
      ? settingsModelsPane()
      : section === 'passwords'
        ? settingsPasswordsPane()
      : section === 'health'
        ? settingsHealthPane()
      : section === 'about'
        ? settingsAboutPane()
        : settingsComingSoon(settingsSectionName(section)));
}

/** The content of a pane — sliced out for testing. Returns the inner nodes. */
function settingsPaneContent(section) {
  passwordsHideAll(); // a section change always wipes any shown password
  return section === 'models' || section === 'index'
    ? settingsModelsPane()
    : section === 'passwords'
      ? settingsPasswordsPane()
    : section === 'health'
      ? settingsHealthPane()
    : section === 'about'
      ? settingsAboutPane()
      : settingsComingSoon(settingsSectionName(section));
}

function settingsComingSoon(name) {
  return emptyBlock(name + ' — coming later', 'This section is not built yet. It will appear here when it is.');
}

/** About: app version + the Android APK downloads (phase-4 phone setup).
 *  APK links ride the WebView DownloadListener; the full release notes and
 *  hashes live at /releases.html (open in a browser). */
function settingsAboutPane() {
  const origin = location.origin;
  // Cloud-gateway WP-08 (contract 13.7): the Profiles block. In the Android
  // WebView the native switcher wins (shown only with more than one
  // profile); on the web an operator on a gateway origin gets the link.
  // Only state/h/window are referenced (settings-ui slice window).
  let profilesBlock = null;
  let nativeProfiles = 0;
  try {
    // 2.0.5: the count rides the ticket; the cached answer fills in and
    // re-renders the pane once native replies (no-change answers never loop).
    nativeProfiles = Number(nativeSyncValue(nativeBridgeCall('profileCount', []), 'vi:profile-count', 0, renderSettingsBody)) || 0;
  } catch { /* a throwing bridge reads as no profile count */ }
  if (nativeBridgeHas('openProfileSwitcher') && nativeProfiles > 1) {
    profilesBlock = [
      h('h3', {}, 'Profiles'),
      h('button', { class: 'act', type: 'button', onclick: () => { nativeBridgeCall('openProfileSwitcher', []); } }, 'Switch profile'),
    ];
  } else if (nativeBridgeHas('signIn') && nativeProfiles === 1 && state.authOptions && state.authOptions.gatewayUrl) {
    // One adopted profile (an upgraded install) behind a gateway, like the
    // chip: signIn() fetches the gateway directory, which is how this install
    // learns its other profiles.
    profilesBlock = [
      h('h3', {}, 'Profiles'),
      h('button', { class: 'act', type: 'button', onclick: () => { nativeBridgeCall('signIn', []); } }, 'Add a profile'),
    ];
  } else if (!nativeBridgeHas('openProfileSwitcher') && state.authOptions && state.authOptions.gatewayUrl && state.meRole === 'operator') {
    profilesBlock = [
      h('h3', {}, 'Profiles'),
      h('a', { href: state.authOptions.gatewayUrl + '/' }, 'Switch profile'),
    ];
  }
  return h('div', { class: 'settings-about-pane' },
    h('p', { class: 'meta' }, 'Voice Inbox · shell ' + SHELL_VERSION),
    profilesBlock,
    h('h3', {}, 'Android app downloads'),
    h('p', {}, 'Signed builds served from this server. Play Protect warns on first install - tap More details, then Install anyway.'),
    h('ul', {},
      h('li', {}, h('a', { href: origin + '/download/VoiceInbox-2.1.2.apk' }, 'VoiceInbox-2.1.2.apk'),
        ' - current (dictation bubble only where you type)'),
      h('li', {}, h('a', { href: origin + '/download/VoiceInbox-1.4.1-10402-fallback.apk' }, 'VoiceInbox-1.4.1 fallback'),
        ' - pre-dictation-rework build; use if a newer build crashes on open'),
      h('li', {}, h('a', { href: origin + '/releases.html' }, 'Releases page'),
        ' - all versions, hashes and install steps (opens outside the app)')),
    h('p', { class: 'meta' }, 'iPhone: no app - Tailscale from the App Store, then open this site in Safari and use Add to Home Screen.'));
}

/** The Models page: summary line, search, filter, CLI cards list, footnote. */
function settingsModelsPane() {
  const nodes = [];
  const summary = settingsSummary();
  if (summary) nodes.push(summary);
  nodes.push(h('div', { class: 'settings-search-row' }, settingsSearchBox(), settingsFiltersButton()));
  if (settingsAnyOff()) {
    nodes.push(settingsOnlyOffFilter());
  }
  const facetChips = settingsFacetChipRow();
  if (facetChips) nodes.push(facetChips);
  if (state.settingsError) {
    nodes.push(h('div', { class: 'settings-error' },
      h('p', { class: 'meta' }, 'Could not load settings: ' + state.settingsError),
      h('button', { class: 'act act-quiet', type: 'button', onclick: () => loadSettings(true) }, 'Try again')));
  } else if (!state.settingsModels) {
    // Still on its way (a section opened first never waits on this payload).
    nodes.push(h('p', { class: 'meta', 'aria-live': 'polite' }, 'Loading…'));
  } else {
    const clis = state.settingsModels || [];
    const filtered = settingsFacetFilterClis(settingsFilterClis(clis));
    const search = state.settingsQuery.trim().toLowerCase();
    const matched = search ? filtered.filter((c) => settingsCliMatches(c, search)) : filtered;
    if (matched.length === 0) {
      nodes.push(emptyBlock('Nothing matches', search ? 'Try different words.' : 'All assistants are on.'));
    } else {
      nodes.push(settingsCliList(matched));
    }
  }
  nodes.push(h('p', { class: 'settings-footnote' },
    'Turn an assistant off and it steps out of the queue entirely. Turning off a single model only hides that model — the assistant keeps working on its others.'));
  return h('div', { class: 'settings-models-pane' }, ...nodes);
}

/** The summary line: one short sentence — "All 10 on · 34 models" when
 *  everything is on, or "2 of 3 on · 1 assistant and 4 models off" when
 *  something is switched off. Omitted entirely when nothing is loaded yet. */
function settingsSummary() {
  const clis = state.settingsModels || [];
  if (clis.length === 0) return null;
  const cliCount = clis.length;
  const cliOn = clis.filter((c) => settingsCliEnabled(c)).length;
  const liveModels = (c) => (c.models || []).filter((m) => !m.retired);
  const modelCount = clis.reduce((n, c) => n + liveModels(c).length, 0);
  const modelOn = clis.reduce((n, c) =>
    n + (settingsCliEnabled(c) ? liveModels(c).filter((m) => settingsModelEnabled(c, m)).length : 0), 0);
  const offCount = cliCount - cliOn;
  const modelOff = modelCount - modelOn;

  const inner = h('span', { class: 'settings-summary-inner' });
  if (offCount === 0) {
    inner.append('All ', h('b', null, String(cliOn)), ' on');
  } else {
    inner.append(h('b', null, String(cliOn)), ' of ', String(cliCount), ' on');
  }
  if (modelCount > 0) {
    inner.append(
      h('span', { class: 'sep' }, ' · '),
      h('b', null, String(modelCount)),
      modelCount === 1 ? ' model' : ' models');
  }
  if (offCount > 0 || modelOff > 0) {
    const parts = [];
    if (offCount > 0) parts.push(offCount + ' assistant' + (offCount > 1 ? 's' : ''));
    if (modelOff > 0) parts.push(modelOff + ' model' + (modelOff > 1 ? 's' : ''));
    inner.append(
      h('span', { class: 'sep' }, ' · '),
      h('span', { class: 'settings-off' }, parts.join(' and ') + ' off'));
  }
  return h('p', { class: 'settings-summary' }, inner);
}

function settingsSearchBox() {
  return h('label', { class: 'settings-search' },
    svgEl('svg', {
      width: '15', height: '15', viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round',
      'stroke-linejoin': 'round', 'aria-hidden': 'true',
    },
      svgEl('circle', { cx: '11', cy: '11', r: '7' }),
      svgEl('path', { d: 'M20 20l-3.5-3.5' })),
    h('input', {
      id: 'settings-search-input',
      class: 'settings-search-input',
      type: 'search',
      placeholder: 'Find an assistant or model',
      autocomplete: 'off',
      value: state.settingsQuery,
      oninput: (ev) => { state.settingsQuery = ev.target.value; renderSettingsBody(); },
    }));
}

function settingsOnlyOffFilter() {
  return h('button', {
    class: 'settings-filter',
    type: 'button',
    'aria-pressed': state.settingsOnlyOff ? 'true' : 'false',
    hidden: !settingsAnyOff(),
    onclick: () => { state.settingsOnlyOff = !state.settingsOnlyOff; renderSettingsBody(); },
  }, 'Only what I switched off');
}

// ---------------------------------------------------------------------------
// Models facet filter + Filters sheet (M2, vi-226af1f6629b, 2026-11-12).
// Client-side only: values are derived from the loaded roster, the selection
// lives in state, and nothing server-side changes.
// ---------------------------------------------------------------------------

/** Org-prefix -> provider names for the Models facet sheet. An id whose org is
 *  not listed carries no provider facet — never guess. */
const SETTINGS_PROVIDER_ORGS = {
  openai: 'OpenAI', google: 'Google', meta: 'Meta', mistral: 'Mistral',
  xai: 'xAI', zai: 'Z.ai', 'zai-org': 'Z.ai', zhipuai: 'Z.ai',
  anthropic: 'Anthropic', nvidia: 'NVIDIA', microsoft: 'Microsoft',
  deepseek: 'DeepSeek', moonshot: 'Moonshot', stepfun: 'StepFun',
  thinkingmachines: 'Thinking Machines', poolside: 'Poolside',
};

/** The provider facet value for one base model id: modelDisplay's maker first,
 *  then the capitalized org prefix segment; null when neither resolves. */
function settingsProviderFacet(cli, baseId) {
  const disp = modelDisplay(cli, baseId);
  if (disp.maker) return disp.maker;
  const id = String(baseId || '');
  const slash = id.indexOf('/');
  if (slash <= 0) return null;
  return SETTINGS_PROVIDER_ORGS[id.slice(0, slash).toLowerCase()] || null;
}

/** The facet sheet's chip values with live-row counts: Assistant = the
 *  assistant's own name, Family = m.family when present else the M1 base id,
 *  Provider = per settingsProviderFacet. Sorted count desc, then name. */
function settingsFacetValues(clis) {
  const rows = clis || state.settingsModels || [];
  const assistant = new Map();
  const family = new Map();
  const provider = new Map();
  const bump = (map, key, n) => { if (key) map.set(key, (map.get(key) || 0) + n); };
  for (const c of rows) {
    const live = (c.models || []).filter((m) => !m.retired);
    if (c.name && live.length > 0) bump(assistant, c.name, live.length);
    for (const m of live) {
      const base = splitModelEffort(c.id, m.id, '').model;
      bump(family, m.family || base, 1);
      bump(provider, settingsProviderFacet(c.id, base), 1);
    }
  }
  const sortFacet = (map) => [...map.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([value, count]) => ({ value, count }));
  return { assistant: sortFacet(assistant), family: sortFacet(family), provider: sortFacet(provider) };
}

/** Whether one live model passes the given facet selection: within a facet OR,
 *  across facets AND, an empty facet = no constraint. */
function settingsModelFacetsOk(c, m, sel) {
  const s = sel || state.settingsFacets;
  const base = splitModelEffort(c.id, m.id, '').model;
  if (s.assistant.size > 0 && !s.assistant.has(c.name || c.id)) return false;
  if (s.family.size > 0 && !s.family.has(m.family || base)) return false;
  if (s.provider.size > 0 && !s.provider.has(settingsProviderFacet(c.id, base))) return false;
  return true;
}

/** Facet filter over the assistant list (M2): a card survives only when at
 *  least one of its live models passes every facet's selection; an empty
 *  selection is a no-op. The text search ANDs on top of this. */
function settingsFacetFilterClis(clis) {
  const s = state.settingsFacets;
  if (!s || (s.assistant.size === 0 && s.family.size === 0 && s.provider.size === 0)) return clis;
  return clis.filter((c) => (c.models || []).some((m) => !m.retired && settingsModelFacetsOk(c, m, s)));
}

/** How many facet values are selected across all three facets. */
function settingsFacetsActiveCount() {
  const s = state.settingsFacets;
  if (!s) return 0;
  return s.assistant.size + s.family.size + s.provider.size;
}

/** Leaving the Models pane resets the facet filter — re-entering starts from
 *  the unfiltered view. */
function settingsResetFacets() {
  state.settingsFacets = { assistant: new Set(), family: new Set(), provider: new Set() };
  state.settingsFacetDraft = null;
  state.settingsFacetQuery = '';
}

/** The Filters button beside the search box; a count badge appears only while
 *  a facet selection is active. */
function settingsFiltersButton() {
  const n = settingsFacetsActiveCount();
  return h('button', {
    class: 'settings-filters-btn', type: 'button',
    'aria-label': 'Filter models',
    onclick: openSettingsFacetSheet,
  }, 'Filters', n > 0 ? h('span', { class: 'settings-filters-count' }, String(n)) : null);
}

/** The active-filter chip row above the assistant list: one chip per selected
 *  value, each removable individually. Null when nothing is selected. */
function settingsFacetChipRow() {
  const s = state.settingsFacets;
  if (!s || settingsFacetsActiveCount() === 0) return null;
  const chips = [];
  for (const facet of ['assistant', 'family', 'provider']) {
    for (const v of s[facet]) {
      chips.push(h('button', {
        class: 'settings-facet-rem', type: 'button',
        'aria-label': 'Remove filter ' + v,
        onclick: () => { s[facet].delete(v); renderSettingsBody(); },
      }, v + ' ×'));
    }
  }
  return h('div', { class: 'settings-facet-row' }, ...chips);
}

/** The Filters bottom sheet, in the Commands sheet's idiom: a chip-list search
 *  over three multi-select sections. The selection is a DRAFT (state.settings-
 *  FacetDraft); Apply commits it, tapping outside or the close button
 *  dismisses without committing. */
let settingsFacetSheetBodyEl = null;

function openSettingsFacetSheet() {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  state.settingsFacetDraft = {
    assistant: new Set(state.settingsFacets.assistant),
    family: new Set(state.settingsFacets.family),
    provider: new Set(state.settingsFacets.provider),
  };
  state.settingsFacetQuery = '';
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSettingsFacetSheet);
  const bodyEl = h('div', { id: 'settings-facet-sheet-body' });
  sheetEl = h('div', {
    class: 'sheet', id: 'settings-facet-sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Filters', tabindex: '-1',
  },
    h('div', { class: 'pill-row' },
      h('span', { class: 'pill' }, 'Filters'),
      h('button', {
        class: 'settings-facet-close', type: 'button', 'aria-label': 'Close',
        onclick: closeSettingsFacetSheet,
      }, '×')));
  sheetEl.appendChild(bodyEl);
  settingsFacetSheetBodyEl = bodyEl;
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
  renderSettingsFacetSheetBody();
}

/** Dismiss the Filters sheet without committing the draft. The app's shared
 *  closeSheet removes the scrim + sheet from the DOM. */
function closeSettingsFacetSheet() {
  closeSheet();
  settingsFacetSheetBodyEl = null;
  state.settingsFacetDraft = null;
}

/** Commit the draft selection and re-render the filtered pane. */
function applySettingsFacets() {
  state.settingsFacets = state.settingsFacetDraft;
  state.settingsFacetDraft = null;
  settingsFacetSheetBodyEl = null;
  closeSheet();
  renderSettingsBody();
}

/** Empty the sheet's draft (the committed selection is untouched). */
function settingsFacetDraftClear() {
  state.settingsFacetDraft = { assistant: new Set(), family: new Set(), provider: new Set() };
  renderSettingsFacetSheetBody();
}

/** The sheet's body: a chip-list search input, the three multi-select
 *  sections, and Clear all / Apply. Re-renders on every draft or search
 *  change. */
function renderSettingsFacetSheetBody() {
  const body = settingsFacetSheetBodyEl;
  if (!body) return;
  const values = settingsFacetValues(state.settingsModels);
  const draft = state.settingsFacetDraft || { assistant: new Set(), family: new Set(), provider: new Set() };
  const q = state.settingsFacetQuery.trim().toLowerCase();
  const section = (title, list, facet) => {
    const shown = q ? list.filter((v) => v.value.toLowerCase().includes(q)) : list;
    return h('div', { class: 'settings-facet-section' },
      h('div', { class: 'settings-facet-title' }, title),
      h('div', { class: 'settings-facet-chips' },
        ...shown.map((v) => h('button', {
          class: 'settings-facet-chip', type: 'button',
          'aria-pressed': draft[facet].has(v.value) ? 'true' : 'false',
          onclick: () => {
            if (draft[facet].has(v.value)) draft[facet].delete(v.value);
            else draft[facet].add(v.value);
            renderSettingsFacetSheetBody();
          },
        }, v.value + ' (' + v.count + ')'))));
  };
  body.replaceChildren(
    h('input', {
      class: 'settings-facet-search', type: 'search',
      placeholder: 'Find a filter', autocomplete: 'off',
      value: state.settingsFacetQuery,
      oninput: (ev) => { state.settingsFacetQuery = ev.target.value; renderSettingsFacetSheetBody(); },
    }),
    section('Assistant', values.assistant, 'assistant'),
    section('Family', values.family, 'family'),
    section('Provider', values.provider, 'provider'),
    h('div', { class: 'settings-facet-actions' },
      h('button', { class: 'act act-quiet', type: 'button', onclick: settingsFacetDraftClear }, 'Clear all'),
      h('button', { class: 'act act-primary', type: 'button', onclick: applySettingsFacets }, 'Apply')));
}

/** Filters CLIs based on the onlyOff filter and search query. */
function settingsFilterClis(clis) {
  let result = clis;
  if (state.settingsOnlyOff) {
    result = result.filter((c) =>
      !settingsCliEnabled(c) || c.models.some((m) => !settingsModelEnabled(c, m)));
  }
  return result;
}

/** Whether a CLI matches the search query (name, sub, or any model name). */
function settingsCliMatches(c, q) {
  if (c.name && c.name.toLowerCase().includes(q)) return true;
  if (c.sub && c.sub.toLowerCase().includes(q)) return true;
  return (c.models || []).some((m) => m.name && m.name.toLowerCase().includes(q));
}

function settingsCliList(clis) {
  return h('div', { class: 'settings-cli-list' },
    ...clis.map((c) => settingsCliCard(c)));
}

/** One CLI card (phone redesign, 2026-10-26): two stacked lines inside the
 *  expand button — line1 is the full name + status dot, line2 a quiet meta
 *  line (status word · model count · "N off"); the master toggle sits right
 *  and the chevron only renders when the card has something to expand. The
 *  master toggle PATCHes immediately with optimistic rollback. Desktop
 *  (>=1024px) keeps today's chip + side-by-side row via CSS. */
function settingsCliCard(c) {
  const key = c.id;
  const isOpen = state.settingsOpen.has(key);
  const cliOn = settingsCliEnabled(c);
  const card = h('section', {
    class: 'settings-cli' + (cliOn ? '' : ' settings-cli-off'),
    dataset: { open: isOpen ? '1' : '0' },
  });

  const line1 = h('div', { class: 'settings-cli-line1' },
    h('span', { class: 'settings-cli-name' }, c.name || c.id),
    isSplitViewport() ? settingsStatusChip(c) : settingsStatusDot(c));

  const live = (c.models || []).filter((m) => !m.retired);
  const count = typeof c.modelCount === 'number' ? c.modelCount : live.length;
  const countText = count > 0
    ? count + (count === 1 ? ' model' : ' models')
    : ((c.models || []).length > 0 ? '0 models' : 'Uses its own default');
  const line2 = h('div', { class: 'settings-cli-line2' });
  if (!isSplitViewport()) {
    line2.append(
      h('span', { class: 'settings-cli-status-word' }, settingsStatusWord(c)),
      h('span', { class: 'sep' }, ' · '));
  }
  line2.append(h('span', null, countText));
  const offCount = live.filter((m) => !settingsModelEnabled(c, m)).length;
  if (offCount) {
    line2.append(h('span', { class: 'settings-cli-off' }, ' · ' + offCount + ' off'));
  }
  // At-a-glance provider state (mobile settings fix, 2026-10-29): the summary
  // row names retired models too, so the shape reads without expanding.
  const retiredCount = (c.models || []).length - live.length;
  if (retiredCount > 0) {
    line2.append(h('span', { class: 'settings-cli-retired meta' }, ' · ' + retiredCount + ' retired'));
  }

  const hasDetail = settingsHasDetail(c);
  const cliToggle = settingsSwitch(cliOn, () => settingsToggleCli(c));

  const head = h('div', { class: 'settings-cli-head' },
    h('button', {
      class: 'settings-cli-open',
      type: 'button',
      'aria-expanded': isOpen ? 'true' : 'false',
      onclick: () => {
        if (!hasDetail) return;
        if (isOpen) state.settingsOpen.delete(key); else state.settingsOpen.add(key);
        card.dataset.open = isOpen ? '0' : '1';
        renderSettingsBody();
      },
    }, line1, line2, hasDetail ? settingsChevron() : null));

  head.append(cliToggle);
  card.appendChild(head);

  if (isOpen && hasDetail) {
    card.appendChild(settingsMetaBlock(c));
    if ((c.models || []).length > 0) card.appendChild(settingsModelRows(c));
  }
  return card;
}

/** True when the card has something worth expanding: model rows, or any
 *  quota/cost/limited/price meta. A zero-model CLI with no meta data renders
 *  no chevron and never expands — one line total. */
function settingsHasDetail(c) {
  if ((c.models || []).length > 0) return true;
  return !!(c.quota || c.limited || c.cost || c.price_summary || settingsDominantPrice(c));
}

/** Phone status dot beside the name — the same tone mapping the desktop chip
 *  uses (ok / cooling / manual), tokens only. */
function settingsStatusDot(c) {
  const cls = (c.status || 'ok') === 'cooling' ? 'settings-dot-cooling'
    : (c.status || 'ok') === 'manual' ? 'settings-dot-manual' : 'settings-dot-ok';
  return h('i', { class: 'settings-cli-dot ' + cls, 'aria-hidden': 'true' });
}

/** The short status word for the phone meta line — a cooling window reads as
 *  a real time, and the manual posture loses its full-length label. */
function settingsStatusWord(c) {
  if (c.cooling) return 'Back in ' + c.cooling;
  const t = c.statusText || 'Ready';
  return t === 'Only when picked' ? 'When picked' : t;
}

/** Status chip — ok/cooling/manual, colored by token-tint. */
function settingsStatusChip(c) {
  const cls = (c.status || 'ok') === 'cooling' ? 'settings-chip-cooling'
    : (c.status || 'ok') === 'manual' ? 'settings-chip-manual' : 'settings-chip-ok';
  return h('span', { class: 'settings-chip ' + cls }, c.statusText || c.status || 'ok');
}

/** Chevron icon — rotates 180deg when open. */
function settingsChevron() {
  return svgEl('svg', {
    width: '16', height: '16', viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round',
    'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'settings-chevron',
  }, svgEl('path', { d: 'M6 9l6 6 6-6' }));
}

/** A toggle switch element (mirrors the mock's .switch). */
function settingsSwitch(on, onToggle) {
  const b = h('button', {
    class: 'settings-switch',
    type: 'button',
    role: 'switch',
    'aria-pressed': on ? 'true' : 'false',
    onclick: (ev) => { ev.stopPropagation(); onToggle(); },
  });
  return b;
}

/** Quota windows grouped by pool, in the order the server sent them. Windows
 *  with no pool (a single-pool worker) form ONE unnamed group, so the plain
 *  two-bar layout is unchanged. */
function settingsQuotaGroups(windows) {
  const pools = windows.map(w => w.pool || null);
  if (windows.length === 0 || pools.some(p => p === null)) return [{ name: null, windows }];
  const order = [];
  const byPool = new Map();
  for (const w of windows) {
    if (!byPool.has(w.pool)) { byPool.set(w.pool, []); order.push(w.pool); }
    byPool.get(w.pool).push(w);
  }
  return order.map(pool => ({
    name: String(byPool.get(pool)[0].label || '').split('/')[0] || pool,
    windows: byPool.get(pool),
  }));
}

/** "Gemini Models/5h" under a "Gemini Models" heading → "5h". */
function settingsQuotaWindowLabel(label, groupName) {
  const text = String(label || '');
  if (!groupName) return text;
  const cut = text.indexOf('/');
  return cut >= 0 ? text.slice(cut + 1) : text;
}

/** True when the assistant's models state DIFFERENT prices (devin: per
 *  model-effort variant) — the rows/table then carry them and no card-level
 *  Price summary is due. One price for every model keeps that summary. */
function settingsHasOwnPrices(c) {
  const keys = new Set();
  for (const m of c.models || []) {
    if (m.retired || m.free) continue;
    if (m.price) keys.add(m.price.join('/'));
    else if (m.costTier) keys.add('tier:' + m.costTier);
  }
  return keys.size > 1;
}

/** The metadata block inside an expanded CLI: quota windows, limited-until, cost,
 *  price. Mirrors the mock's metaBlock(). */
function settingsMetaBlock(c) {
  const box = h('div', { class: 'settings-meta' });

  if (c.quota) {
    // One worker can carry several quota pools (each model family has its own
    // limits). When it does, name the family once and keep the row label short;
    // a single-pool worker renders exactly as before.
    for (const group of settingsQuotaGroups(c.quota.windows || [])) {
      if (group.name) box.appendChild(h('div', { class: 'settings-q-group' }, group.name));
      for (const w of group.windows) {
        const row = h('div', { class: 'settings-q-row' },
          h('span', { class: 'settings-q-k' }, settingsQuotaWindowLabel(w.label, group.name)),
          h('span', { class: 'settings-q-bar' },
            h('i', {
              class: 'settings-q-fill' + (w.pct >= 95 ? ' settings-q-full' : ''),
              style: { width: Math.min(100, w.pct) + '%' },
            })),
          h('span', { class: 'settings-q-v' }, w.pct + '%'));
        box.appendChild(row);
        if (w.resets) {
          box.appendChild(h('div', { class: 'settings-q-sub' }, 'resets ' + w.resets));
        }
      }
    }
    if (c.statusDetail) {
      box.appendChild(h('div', { class: 'settings-q-sub settings-q-note' }, c.statusDetail));
    }
    const foot = h('div', {
      class: 'settings-meta-foot' + (c.quota.stale ? ' settings-meta-stale' : ''),
    }, 'Measured ' + (c.quota.at || c.quota.measured_at || 'unknown') +
      (c.quota.stale ? ' — old, refresh before trusting it' : ''));
    box.appendChild(foot);
  } else {
    box.appendChild(h('div', { class: 'settings-meta-none' },
      'No usage window is reported — its state comes from the last run.'));
  }

  if (c.limited) {
    const l = h('div', { class: 'settings-meta-line' },
      h('span', { class: 'settings-meta-k' }, 'Limited until'),
      h('span', { class: 'settings-meta-v settings-warn' }, c.limited.until));
    box.appendChild(l);
    box.appendChild(h('div', { class: 'settings-q-sub' }, c.limited.reason));
  }

  // Per-model bench limits (v229): one line per individually limited model,
  // same visual family as the assistant-level limited row above.
  for (const b of c.benches || []) {
    const l = h('div', { class: 'settings-meta-line' },
      h('span', { class: 'settings-meta-k' }, 'Limited until'),
      h('span', { class: 'settings-meta-v settings-warn' }, b.model + ' · ' + b.until));
    box.appendChild(l);
    box.appendChild(h('div', { class: 'settings-q-sub' }, b.reason));
  }

  if (c.cost) {
    const l = h('div', { class: 'settings-meta-line' },
      h('span', { class: 'settings-meta-k' }, 'Cost, this week'),
      h('span', { class: 'settings-meta-v' },
        '$' + Number(c.cost.usd || 0).toFixed(2) +
        ' · ' + (c.cost.tokens || '0') + ' tokens · ' + (c.cost.runs || 0) + ' runs' +
        ((c.cost.unpriced_runs || 0) > 0 ? ', ' + c.cost.unpriced_runs + ' runs unpriced' : '')));
    box.appendChild(l);
    box.appendChild(h('div', { class: 'settings-q-sub' },
      'estimated at list API prices — a subscription plan is not billed this way'));
  }

  // Per-model prices (devin prices every model-effort variant) sit on the
  // rows themselves; a card-level "Price" summary would only restate them.
  const ownPrices = settingsHasOwnPrices(c);
  const dom = ownPrices ? null : settingsDominantPrice(c);
  if (dom) {
    const l = h('div', { class: 'settings-meta-line' },
      h('span', { class: 'settings-meta-k' }, 'Price'),
      h('span', { class: 'settings-meta-v' }, settingsPriceLabel(dom.key) +
        (dom.count > 1 ? ' · ' + dom.count + ' of ' + (c.models?.length || 0) + ' models' : '')));
    box.appendChild(l);
  } else if (!ownPrices && c.price_summary) {
    // The server carries a per-CLI price summary even when no single model
    // resolves to a price — render it once here, never fabricate per-model prices.
    const ps = c.price_summary;
    const l = h('div', { class: 'settings-meta-line' },
      h('span', { class: 'settings-meta-k' }, 'Price'),
      h('span', { class: 'settings-meta-v' },
        settingsPriceLabel(ps.input + '/' + ps.output + '/' + (ps.cache_read ?? '')) +
        ' · ' + ps.models + ' of ' + ps.models_total + ' models'));
    box.appendChild(l);
  }

  return box;
}

/** A model's price identity: 'free' for a free model (free wins over a stated
 *  $0 rate, so devin's free variants never read as "$0 in / $0 out"), else
 *  "<in>/<out>" for a stated rate, else null. */
function settingsPriceKey(m) {
  if (m.free) return 'free';
  return m.price ? m.price.join('/') : null;
}

/** The one price most models in this CLI share — shown once in the block. */
function settingsDominantPrice(c) {
  const counts = new Map();
  for (const m of c.models || []) {
    const k = settingsPriceKey(m);
    if (!k) continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let best = null, n = 0;
  for (const [k, v] of counts) if (v > n) { best = k; n = v; }
  return best ? { key: best, count: n } : null;
}

function settingsPriceLabel(key) {
  if (key === 'free') return 'free';
  const [i, o] = key.split('/');
  return '$' + i + ' in / $' + o + ' out per million tokens';
}

/** The one fact a model row carries on its right. A model with no stated
 *  rate but a provider cost-tier word ("High cost") shows that word. */
function settingsModelFact(m, dom) {
  if (m.limited) return 'limited until ' + m.limited;
  const key = settingsPriceKey(m);
  if (!key) return m.costTier || '';
  if (!dom || key === dom.key) return '';
  if (m.free) return 'free';
  return '$' + m.price[0] + ' in / $' + m.price[1] + ' out';
}

/** "3" / "1–2" over a list of numbers (min–max; one value collapses). */
function settingsSpan(values) {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  return lo === hi ? String(lo) : lo + '–' + hi;
}

/** The in/out separator: a slash between NARROW NO-BREAK spaces (U+202F).
 *  "$1.25/$10" ran the two prices together; full spaces made the widest
 *  price touch its cell edges on a phone; thin spaces separate them at about
 *  half the width, and a no-break space can never wrap a price in two. */
const SETTINGS_PRICE_SEP = '\u202F/\u202F';

/** The shorthand price of a set of models: "$3/$15" (input/output USD per
 *  1M tokens — the Paid section header states "per 1M tokens, in/out" once;
 *  the "$" stays on every value, because without it "3/15" reads as a date
 *  or a fraction, not a price), a range "$1–2/$5–8" when the set's rates
 *  differ (a "lightning" variant beside the plain one), the provider's
 *  cost-tier word when no rate is stated, or '' (free, or nothing known). */
function settingsPriceShort(models) {
  const priced = models.filter((m) => !m.free && m.price);
  if (priced.length > 0) {
    return '$' + settingsSpan(priced.map((m) => m.price[0])) + SETTINGS_PRICE_SEP + '$' + settingsSpan(priced.map((m) => m.price[1]));
  }
  const tiers = [...new Set(models.filter((m) => !m.free).map((m) => m.costTier).filter(Boolean))];
  return tiers.join(', ');
}

/** Page size for long model sections (devin ~900 rows, kilo ~430). */
const SETTINGS_MODELS_PAGE = 25;

/** Pure pagination math (brief 03): clamp `page` into the valid range and
 *  return the slice bounds over `total` rows at `size` per page. total 0 ⇒
 *  0 pages, empty bounds. */
function settingsPageSlice(total, page, size) {
  const pages = total > 0 ? Math.ceil(total / size) : 0;
  const clamped = Math.min(Math.max(page, 0), Math.max(0, pages - 1));
  const start = clamped * size;
  return { start, end: Math.min(total, start + size), pages, page: clamped };
}

/** A section's master-knob state over its live rows: 'all' | 'none' | 'mixed'.
 *  Computed from the EFFECTIVE state (settingsModelEnabled), so the knob always
 *  agrees with the row switches the operator sees. */
function settingsGroupState(c, rows) {
  const on = rows.filter((m) => settingsModelEnabled(c, m)).length;
  if (rows.length === 0 || on === 0) return 'none';
  if (on === rows.length) return 'all';
  return 'mixed';
}

/** A section's open state: an explicit operator choice (settingsSectionOpen)
 *  wins over the caller's default. */
function settingsSectionIsOpen(cliId, sectionId, defaultOpen) {
  const explicit = state.settingsSectionOpen.get(cliId + ':' + sectionId);
  return typeof explicit === 'boolean' ? explicit : defaultOpen;
}

// ---------------------------------------------------------------------------
// M1 (vi-226af1f6629b, 2026-11-12): effort variants of one base model collapse
// into ONE row — base display name, Default badge when ANY member is default,
// one master toggle over all members, one chip per distinct effort word. A
// group with one member renders exactly as today (settingsModelRow verbatim).
// ---------------------------------------------------------------------------

/** A Models-page model name: the maker (when known) in the family grey, then
 *  the model in ink — the same treatment as the price table's maker line, on
 *  every row, so "Claude" never reads two ways on one page. The text stays
 *  "Claude · Sonnet 5.5". */
function settingsNameNode(maker, name) {
  return h('span', { class: 'settings-m-name' },
    maker ? h('span', { class: 'settings-m-maker' }, maker + ' · ') : null, name);
}

/** Group a section's live rows by the base model id (splitModelEffort's model
 *  with the effort suffix removed). Order follows the server's row order. */
function settingsModelGroups(c, rows) {
  const groups = [];
  const byKey = new Map();
  for (const m of rows) {
    const sp = splitModelEffort(c.id, m.id, '');
    let base = sp.model;
    let variant = sp.variant;
    // An id with no effort word ending in -1m (glm-5-2-1m) is the 1M variant of
    // its base: it joins the effort rows that carry the same variant.
    if (!variant && base.length > 3 && base.slice(-3).toLowerCase() === '-1m') {
      base = base.slice(0, -3);
      variant = '1m';
    }
    // (base, variant): a normal and a fast/priority/lightning variant of one
    // model are different prices, so they are different groups (rows).
    const key = base + '\u0000' + variant;
    let g = byKey.get(key);
    if (!g) { g = { base, variant, members: [] }; byKey.set(key, g); groups.push(g); }
    g.members.push(m);
  }
  return groups;
}

/** A group variant as the row name shows it: "1m" reads "1M context". */
function settingsVariantLabel(variant) {
  return variant === '1m' ? '1M context' : variant;
}

/** The readable name of a (base, variant) group row — shared by the grouped
 *  plain row, the single-price row and the price table. The family display name
 *  plus the group's variant ("(fast)", "(priority)", "(lightning)", "(1M
 *  context)"), else the catalog label of a lone member. */
function settingsGridRowNameParts(c, group) {
  const disp = modelDisplay(c.id, group.base);
  const parts = [];
  if (group.variant) parts.push(settingsVariantLabel(group.variant));
  if (disp.variant) parts.push(disp.variant);
  const variantStr = parts.length ? ' (' + parts.join(', ') + ')' : '';
  if (disp.name) return { maker: disp.maker || '', name: disp.name + variantStr };
  if (group.members.length === 1 && group.members[0].name && group.members[0].name !== group.members[0].id) {
    return { maker: '', name: group.members[0].name };
  }
  return { maker: '', name: group.base + variantStr };
}

/** The group members carrying one effort word — a chip's toggle set. */
function settingsEffortMembers(c, group, effort) {
  return group.members.filter((m) => splitModelEffort(c.id, m.id, '').effort === effort);
}

/** One grouped effort row: the base model's display name, a Default badge when
 *  ANY member is default, the limited/price fact (limited wins, warn style,
 *  when ANY member is limited; price = first non-empty member fact), one chip
 *  per distinct effort word (tri-state like the section knob, small), and a
 *  master settings-switch over all members (select-all semantics, same as
 *  settingsToggleModelGroup). */
function settingsModelGroupRow(c, group) {
  const members = group.members;
  const gs = settingsGroupState(c, members);
  // One chip per distinct effort word, in first-appearance order.
  const efforts = [];
  for (const m of members) {
    const e = splitModelEffort(c.id, m.id, '').effort;
    if (e && !efforts.includes(e)) efforts.push(e);
  }
  // Chips read in effort order (none ... max), whatever order the server sent.
  efforts.sort((a, b) => settingsEffortRankOf(a) - settingsEffortRankOf(b));
  // A priced row (or one with many chips) puts its chips on their own line
  // under the name, so the name never gets squeezed into a broken word.
  const pricedTag = !members.some((m) => m.limited) && settingsHasOwnPrices(c) && !!settingsPriceShort(members);
  const li = h('li', { class: 'settings-model' + (gs === 'none' ? ' settings-model-off' : '') + (efforts.length > 0 && (pricedTag || efforts.length > 3) ? ' settings-model-chips' : '') });
  const parts = settingsGridRowNameParts(c, group);
  li.appendChild(settingsNameNode(parts.maker, parts.name));
  if (members.some((m) => m.def)) {
    li.appendChild(h('span', { class: 'settings-badge' }, 'Default'));
  }
  // One fact on the right: limited (warn) beats price; price = first
  // non-empty member fact against the section's dominant price. A section whose
  // models state DIFFERENT prices (no card-level Price line) shows the group's
  // own price instead, as the same tag a lone row uses.
  const limited = members.find((m) => m.limited);
  if (limited) {
    li.appendChild(h('span', { class: 'settings-m-fact settings-warn' }, 'limited until ' + limited.limited));
  } else if (settingsHasOwnPrices(c)) {
    const price = settingsPriceShort(members);
    if (price) li.appendChild(h('span', { class: 'settings-price-tag' }, price));
  } else {
    const dom = settingsDominantPrice(c);
    for (const m of members) {
      const fact = settingsModelFact(m, dom);
      if (fact) { li.appendChild(h('span', { class: 'settings-m-fact' }, fact)); break; }
    }
  }
  if (efforts.length > 0) {
    const chipRow = h('span', { class: 'settings-effort-chips' });
    for (const e of efforts) {
      const em = settingsEffortMembers(c, group, e);
      const cs = settingsGroupState(c, em);
      chipRow.appendChild(h('button', {
        class: 'settings-effort-chip' + (cs === 'all' ? ' settings-effort-on' : cs === 'mixed' ? ' settings-effort-mixed' : ''),
        type: 'button',
        role: 'checkbox',
        'aria-checked': cs === 'all' ? 'true' : cs === 'mixed' ? 'mixed' : 'false',
        'aria-label': e + ' effort models',
        onclick: (ev) => { ev.stopPropagation(); settingsToggleModelGroup(c, em); },
      }, settingsEffortWord(e)));
    }
    li.appendChild(chipRow);
  }
  // Master toggle: all-on -> turn all off; mixed/all-off -> turn all on
  // (select-all, settingsToggleModelGroup); aria-checked carries the knob's
  // tri-state so a mixed group never reads as a plain ON switch.
  li.appendChild(h('button', {
    class: 'settings-switch', type: 'button', role: 'switch',
    'aria-pressed': gs === 'all' ? 'true' : 'false',
    'aria-checked': gs === 'mixed' ? 'mixed' : null,
    onclick: (ev) => { ev.stopPropagation(); settingsToggleModelGroup(c, members); },
  }));
  return li;
}

/** One live model row — per-model switch, Default badge, one fact on the
 *  right. Shared verbatim by every section; also the single-member group
 *  shape (M1 keeps a lone variant's row byte-identical to today's). */
function settingsModelRow(c, m) {
  const on = settingsModelEnabled(c, m);
  // A priced model with no effort variants (a section with effort variants
  // renders as the price grid instead) shows its price as a tag; the row's
  // own switch is its toggle.
  const price = settingsPriceShort([m]);
  const li = h('li', { class: 'settings-model' + (on ? '' : ' settings-model-off') });
  // Split model/effort for ANY cli when model carries effort suffix (2026-11-09): display-only, stored model unchanged.
  let displayName = m.name || m.id || '';
  let maker = '';
  let effortTag = '';
  const split = splitModelEffort(c.id, m.id, '');
  // Use modelDisplay for recognised families (rule 4 rows 1-10)
  const disp = modelDisplay(c.id, split.model);
  if (disp.name) {
    const variantParts = [];
    if (split.variant) variantParts.push(settingsVariantLabel(split.variant));
    if (disp.variant) variantParts.push(disp.variant);
    const variantStr = variantParts.length ? ' (' + variantParts.join(', ') + ')' : '';
    maker = disp.maker || '';
    displayName = disp.name + variantStr;
    // Extract effort from split if present
    if (split.effort) {
      effortTag = split.effort + ' effort';
    }
  } else {
    // Fallback to existing catalog-name logic
    if (split.effort) {
      // Remove trailing " (<Effort>)" from label if it matches split effort
      const effortParen = new RegExp('\\s*\\(\\s*' + split.effort + '\\s*\\)\\s*$', 'i');
      displayName = displayName.replace(effortParen, '');
      // If no label, use the split model id
      if (!m.name || m.name === m.id) displayName = split.model;
      effortTag = split.effort + ' effort';
    } else {
      displayName = split.model;
    }
  }
  li.appendChild(settingsNameNode(maker, displayName));
  if (m.def) {
    li.appendChild(h('span', { class: 'settings-badge' }, 'Default'));
  }
  const fact = m.limited || !price ? settingsModelFact(m, settingsDominantPrice(c)) : '';
  if (fact) {
    li.appendChild(h('span', { class: 'settings-m-fact' + (m.limited ? ' settings-warn' : '') }, fact));
  }
  if (price) {
    li.appendChild(h('span', { class: 'settings-price-tag' }, price));
  } else if (effortTag) {
    li.appendChild(h('span', { class: 'settings-badge settings-badge-quiet settings-m-effort' }, effortTag));
  }
  li.appendChild(settingsSwitch(on, () => settingsToggleModel(c, m), true));
  return li;
}

// ---------------------------------------------------------------------------
// Price grid (2026-11-15): a section whose effort variants carry prices (devin
// prices every model-effort variant) renders as a grid — the effort words
// ONCE as column headings, each row's cells holding only "in/out" prices
// (the section head states "$ per 1M tokens"). Repeating "Medium $6/$30" on
// every row spent the width the model name needs; here a cell fits the number
// and the columns line up for comparison. Sections without prices keep the
// word chips (they fit on one line already).
// ---------------------------------------------------------------------------

const SETTINGS_EFFORT_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function settingsEffortRankOf(e) {
  const i = SETTINGS_EFFORT_RANK.indexOf(e);
  return i === -1 ? SETTINGS_EFFORT_RANK.length : i;
}

/** The price table's columns for a section: every effort word its rows
 *  carry, in effort order — or null unless some model prices its efforts
 *  DIFFERENTLY (one price for everything is the card's one Price line, and
 *  the section keeps its word chips). ONE heading serves the whole section:
 *  models do not share one effort scale (Low/Medium/High beside
 *  Minimal…XHigh beside Medium/High/Max), so a model simply leaves the
 *  columns it lacks empty. The name sits on its own line above the cells, so
 *  the cells get the full row width and even six columns fit a phone without
 *  sideways scrolling. Computed over the WHOLE section so paging and search
 *  never reshuffle it. */
function settingsPriceGridColumns(c, groups) {
  const seen = new Set();
  let differential = false;
  for (const g of groups) {
    const keys = new Set();
    for (const m of g.members) {
      const e = splitModelEffort(c.id, m.id, '').effort;
      if (!e) continue;
      seen.add(e);
      if (!m.free && m.price) keys.add(m.price.join('/'));
    }
    // Differential pricing: some model's efforts cost different amounts.
    if (keys.size > 1) differential = true;
  }
  if (!differential) return null;
  return [...seen].sort((a, b) => settingsEffortRankOf(a) - settingsEffortRankOf(b));
}

function settingsGroupHasEffort(c, group) {
  return group.members.some((m) => splitModelEffort(c.id, m.id, '').effort);
}

function settingsEffortWord(e) {
  if (e === 'xhigh') return 'XHigh';
  return e.charAt(0).toUpperCase() + e.slice(1);
}

function settingsGridRowName(c, group) {
  const p = settingsGridRowNameParts(c, group);
  return (p.maker ? p.maker + ' · ' : '') + p.name;
}

/** A single-price model in a priced section (no per-effort pricing): a plain
 *  row — name, its one "in/out" price, its switch. */
function settingsSinglePriceRow(c, group) {
  const members = group.members;
  const gs = settingsGroupState(c, members);
  const li = h('li', { class: 'settings-model settings-grid-row-single' + (gs === 'none' ? ' settings-model-off' : '') });
  const parts = settingsGridRowNameParts(c, group);
  li.appendChild(settingsNameNode(parts.maker, parts.name));
  if (members.some((m) => m.def)) li.appendChild(h('span', { class: 'settings-badge' }, 'Default'));
  const limited = members.find((m) => m.limited);
  if (limited) li.appendChild(h('span', { class: 'settings-m-fact settings-warn' }, 'limited until ' + limited.limited));
  const price = settingsPriceShort(members);
  li.appendChild(h('span', { class: 'settings-grid-span', title: price.startsWith('$') ? price + ' per 1M tokens, in/out' : null }, price || '—'));
  li.appendChild(h('button', {
    class: 'settings-switch', type: 'button', role: 'switch',
    'aria-pressed': gs === 'all' ? 'true' : 'false',
    'aria-checked': gs === 'mixed' ? 'mixed' : null,
    onclick: (ev) => { ev.stopPropagation(); settingsToggleModelGroup(c, members); },
  }));
  return li;
}

/** The price table for models priced per effort (devin). Column 1 is the
 *  model (family + model), pinned left; the LAST column is the model's master
 *  switch, pinned right; the efforts sit in the middle, one column per effort
 *  word named once in the header row, and scroll sideways between the two
 *  pinned columns. Each cell is that effort's price and its toggle; an effort
 *  the model lacks is an empty cell. When the efforts do not fit, only a row
 *  with prices past the visible edge shows the swipe hint (fade + chevron,
 *  just left of the switch; a tap scrolls there). A filler track before the
 *  switch keeps the switches flush right with the plain rows above. */
function settingsPriceTable(c, groups, cols) {
  // Rows are independent grids sharing ONE template, so the cell track is a
  // fixed width: the widest cell text of the whole table (10px of padding
  // beside it), never narrower than the --pt-cell floor.
  let widest = 1;
  for (const g of groups) {
    for (const e of cols) {
      const em = settingsEffortMembers(c, g, e);
      if (em.length === 0) continue;
      const p = settingsPriceShort(em);
      const text = p.startsWith('$') ? p : (em.every((m) => m.free) ? 'free' : '—');
      widest = Math.max(widest, text.length);
    }
  }
  const template = { gridTemplateColumns:
    'var(--pt-name) repeat(' + cols.length + ', max(var(--pt-cell), calc(' + widest + 'ch + 10px))) minmax(0, 1fr) var(--pt-switch)' };
  const table = h('div', {
    class: 'settings-ptable', role: 'group', 'aria-label': 'Prices by effort',
    onscroll: (ev) => settingsUpdatePriceHints(ev.currentTarget),
  });
  table.appendChild(h('div', { class: 'settings-ptable-row settings-ptable-head', style: template, 'aria-hidden': 'true' },
    h('span', { class: 'settings-ptable-name' }),
    ...cols.map((e) => h('span', { class: 'settings-grid-label' }, settingsEffortWord(e))),
    h('span', { class: 'settings-ptable-edge' }),
    h('span', { class: 'settings-ptable-switch' })));
  for (const group of groups) table.appendChild(settingsPriceTableRow(c, group, cols, template, table));
  // Hints need real layout: measure once the table is in the page.
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => settingsUpdatePriceHints(table));
  return table;
}

function settingsPriceTableRow(c, group, cols, template, table) {
  const members = group.members;
  const gs = settingsGroupState(c, members);
  const row = h('div', { class: 'settings-ptable-row settings-grid-row' + (gs === 'none' ? ' settings-model-off' : ''), style: template });
  // Column 1 = family + model: the maker small on top, the model under it —
  // two deliberate lines instead of "Claude · Fable 5.1" wrapping mid-name.
  const parts = settingsGridRowNameParts(c, group);
  const name = h('span', { class: 'settings-ptable-name', title: settingsGridRowName(c, group) },
    h('span', { class: 'settings-ptable-model' },
      parts.maker ? h('span', { class: 'settings-ptable-maker' }, parts.maker) : null,
      h('span', { class: 'settings-m-name' }, parts.name)));
  if (members.some((m) => m.def)) name.appendChild(h('span', { class: 'settings-badge' }, 'Default'));
  const limited = members.find((m) => m.limited);
  if (limited) name.appendChild(h('span', { class: 'settings-m-fact settings-warn' }, 'limited until ' + limited.limited));
  row.appendChild(name);
  for (const e of cols) {
    const em = settingsEffortMembers(c, group, e);
    if (em.length === 0) { row.appendChild(h('span', { class: 'settings-grid-gap' })); continue; }
    const cs = settingsGroupState(c, em);
    const price = settingsPriceShort(em);
    const stated = price.startsWith('$');
    row.appendChild(h('button', {
      class: 'settings-effort-chip settings-grid-cell' + (cs === 'all' ? ' settings-effort-on' : cs === 'mixed' ? ' settings-effort-mixed' : ''),
      type: 'button',
      role: 'checkbox',
      'aria-checked': cs === 'all' ? 'true' : cs === 'mixed' ? 'mixed' : 'false',
      'aria-label': e + ' effort models',
      title: settingsEffortWord(e) + (price ? ': ' + (stated ? price.replace(SETTINGS_PRICE_SEP, ' in / ') + ' out per 1M tokens' : price) : ''),
      onclick: (ev) => { ev.stopPropagation(); settingsToggleModelGroup(c, em); },
    }, stated ? price : (em.every((m) => m.free) ? 'free' : '—')));
  }
  // The swipe hint: a zero-width last column that sticks to the table's right
  // edge; shown (class on the row) only while this row has prices past it.
  row.appendChild(h('span', { class: 'settings-ptable-edge' },
    h('button', {
      class: 'settings-ptable-more', type: 'button', tabindex: '-1', 'aria-hidden': 'true',
      onclick: (ev) => {
        ev.stopPropagation();
        const pinned = (row.firstChild ? row.firstChild.offsetWidth : 0) + (row.lastChild ? row.lastChild.offsetWidth : 0);
        table.scrollBy({ left: Math.max(40, table.clientWidth - pinned), behavior: 'smooth' });
      },
    }, '›')));
  // Last column, pinned right: the model's master switch.
  row.appendChild(h('span', { class: 'settings-ptable-switch' }, h('button', {
    class: 'settings-switch', type: 'button', role: 'switch',
    'aria-pressed': gs === 'all' ? 'true' : 'false',
    'aria-checked': gs === 'mixed' ? 'mixed' : null,
    onclick: (ev) => { ev.stopPropagation(); settingsToggleModelGroup(c, members); },
  })));
  return row;
}

/** Mark each row that has a price cell (not an empty column) past the
 *  table's visible right edge — those rows show the swipe hint. Needs real
 *  layout; a no-op without it. */
function settingsUpdatePriceHints(table) {
  if (!table || typeof table.querySelectorAll !== 'function') return;
  // Scrolled off the start: the pinned model column casts a soft edge so the
  // cells sliding under it read as "more to the left".
  table.classList.toggle('settings-ptable-scrolled', table.scrollLeft > 0);
  for (const row of table.querySelectorAll('.settings-grid-row')) {
    // The visible edge for prices is the pinned switch column's left side.
    const edge = table.scrollLeft + table.clientWidth - (row.lastChild ? row.lastChild.offsetWidth : 0);
    let hidden = false;
    for (const cell of row.querySelectorAll('.settings-grid-cell')) {
      if (cell.offsetLeft + cell.offsetWidth > edge + 1) { hidden = true; break; }
    }
    row.classList.toggle('settings-ptable-has-more', hidden);
  }
}

// A resize (rotation, window drag) changes which prices fit, so re-measure the
// hints — only while the Settings view is showing, and never assuming a full
// document (other views and the test harnesses run with a minimal one).
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('resize', () => {
    if (typeof state === 'undefined' || state.view !== 'settings') return;
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    for (const t of document.querySelectorAll('.settings-ptable')) settingsUpdatePriceHints(t);
  });
}

/** A retired model row (omitted from the current-lineup catalog): dimmed,
 *  non-toggleable, quiet badge — never counts toward "off". */
function settingsModelRetiredRow(c, m) {
  const li = h('li', { class: 'settings-model settings-model-retired' });
  // Split model/effort for ANY cli when model carries effort suffix (2026-11-09): display-only, stored model unchanged.
  let displayName = m.name || m.id || '';
  let maker = '';
  let effortTag = '';
  const split = splitModelEffort(c.id, m.id, '');
  // Use modelDisplay for recognised families (rule 4 rows 1-10)
  const disp = modelDisplay(c.id, split.model);
  if (disp.name) {
    const variantParts = [];
    if (split.variant) variantParts.push(settingsVariantLabel(split.variant));
    if (disp.variant) variantParts.push(disp.variant);
    const variantStr = variantParts.length ? ' (' + variantParts.join(', ') + ')' : '';
    maker = disp.maker || '';
    displayName = disp.name + variantStr;
    // Extract effort from split if present
    if (split.effort) {
      effortTag = split.effort + ' effort';
    }
  } else {
    // Fallback to existing catalog-name logic
    if (split.effort) {
      const effortParen = new RegExp('\\s*\\(\\s*' + split.effort + '\\s*\\)\\s*$', 'i');
      displayName = displayName.replace(effortParen, '');
      if (!m.name || m.name === m.id) displayName = split.model;
      effortTag = split.effort + ' effort';
    } else {
      displayName = split.model;
    }
  }
  li.appendChild(settingsNameNode(maker, displayName));
  if (effortTag) {
    li.appendChild(h('span', { class: 'settings-badge settings-badge-quiet settings-m-effort' }, effortTag));
  }
  li.appendChild(h('span', { class: 'settings-badge settings-badge-quiet' },
    'Retired — kept for older records'));
  return li;
}

/** A section's pager: Previous / range / Next over the current page. Only
 *  rendered for sections longer than one page. */
function settingsPager(mapKey, slice, total) {
  const pager = h('div', { class: 'settings-pager' });
  pager.appendChild(h('button', {
    type: 'button',
    disabled: slice.page <= 0,
    'aria-label': 'Previous ' + SETTINGS_MODELS_PAGE + ' models',
    onclick: () => {
      state.settingsSectionPage.set(mapKey, Math.max(0, slice.page - 1));
      renderSettingsBody();
    },
  }, 'Previous'));
  pager.appendChild(h('span', { class: 'settings-pager-range' },
    (slice.start + 1) + '–' + slice.end + ' of ' + total));
  pager.appendChild(h('button', {
    type: 'button',
    disabled: slice.page >= slice.pages - 1,
    'aria-label': 'Next ' + SETTINGS_MODELS_PAGE + ' models',
    onclick: () => {
      state.settingsSectionPage.set(mapKey, Math.min(slice.pages - 1, slice.page + 1));
      renderSettingsBody();
    },
  }, 'Next'));
  return pager;
}

/** A Fusion catalog label without its wrapper: "Fusion (Claude Opus 5.5 Medium
 *  + SWE-2 Medium)" reads "Claude Opus 5.5 Medium + SWE-2 Medium". Falls back to
 *  the label as sent, else the id. Fusion ids never go through splitModelEffort. */
function settingsFusionName(m) {
  const label = String(m.name || '');
  const hit = /^Fusion\s*\(([\s\S]*)\)\s*$/.exec(label);
  if (hit && hit[1].trim()) return hit[1].trim();
  return label || m.id || '';
}

/** The Fusion family (hundreds of "main model + helper model" combinations
 *  that state only a cost tier) as ONE collapsible block under a live section:
 *  head = title, quiet note, count, the cost tiers, chevron, and a master knob
 *  over every Fusion row; collapsed by default. While a search is active the
 *  block shows only the matching rows (open), or is omitted when none match. */
function settingsFusionBlock(c, def, fusionAll) {
  const q = state.settingsQuery.trim().toLowerCase();
  let rows = fusionAll;
  if (q) {
    rows = fusionAll.filter((m) =>
      String(m.id || '').toLowerCase().includes(q) || String(m.name || '').toLowerCase().includes(q));
    if (rows.length === 0) return null;
  }
  const sid = def.id + '-fusion';
  const mapKey = c.id + ':' + sid;
  const open = q ? true : settingsSectionIsOpen(c.id, sid, false);
  const tiers = [...new Set(fusionAll.map((m) => m.costTier).filter(Boolean))];
  const block = h('div', {
    class: 'settings-family-block',
    'data-family-block': 'Fusion',
    'data-open': open ? '1' : '0',
  });
  const head = h('div', { class: 'settings-section-head settings-family-head' });
  head.appendChild(h('button', {
    class: 'settings-section-toggle settings-family-toggle',
    type: 'button',
    'aria-expanded': open ? 'true' : 'false',
    'aria-label': 'Fusion, ' + fusionAll.length + ', ' + (open ? 'expanded' : 'collapsed'),
    onclick: () => {
      state.settingsSectionOpen.set(mapKey, !settingsSectionIsOpen(c.id, sid, false));
      renderSettingsBody();
    },
  },
    h('span', { class: 'settings-family-title' }, 'Fusion'),
    h('span', { class: 'settings-family-note' }, 'Each pairs a main model with a helper model'),
    h('span', { class: 'settings-section-count' }, String(fusionAll.length)),
    tiers.length > 0 ? h('span', { class: 'settings-family-tiers' }, tiers.join(', ')) : null,
    settingsChevron()));
  const groupState = settingsGroupState(c, fusionAll);
  head.appendChild(h('button', {
    class: 'settings-group-toggle',
    type: 'button',
    role: 'checkbox',
    'aria-checked': groupState === 'all' ? 'true' : groupState === 'mixed' ? 'mixed' : 'false',
    'aria-label': 'All Fusion models',
    onclick: (ev) => { ev.stopPropagation(); settingsToggleModelGroup(c, fusionAll); },
  }));
  block.appendChild(head);
  if (open) {
    const slice = settingsPageSlice(rows.length, state.settingsSectionPage.get(mapKey) || 0, SETTINGS_MODELS_PAGE);
    const ul = h('ul', { class: 'settings-models' });
    for (const m of rows.slice(slice.start, slice.end)) {
      const on = settingsModelEnabled(c, m);
      const li = h('li', { class: 'settings-model settings-fusion-row' + (on ? '' : ' settings-model-off') });
      li.appendChild(settingsNameNode('', settingsFusionName(m)));
      // The row's cost tier rides the price tag (always visible); the phone
      // layout hides plain facts, so only the limited warning uses one.
      if (m.limited) li.appendChild(h('span', { class: 'settings-m-fact settings-warn' }, 'limited until ' + m.limited));
      const tag = settingsPriceShort([m]);
      if (tag) li.appendChild(h('span', { class: 'settings-price-tag' }, tag));
      li.appendChild(settingsSwitch(on, () => settingsToggleModel(c, m), true));
      ul.appendChild(li);
    }
    block.appendChild(ul);
    if (rows.length > SETTINGS_MODELS_PAGE) block.appendChild(settingsPager(mapKey, slice, rows.length));
  }
  return block;
}

/** Model rows inside an expanded CLI (brief 03, vi-7ba17b9a19f5): collapsible
 *  sections instead of one flat list. Both kinds present ⇒ "Free" (open) +
 *  "Paid" (collapsed); a single kind ⇒ one "Models" section (open). Retired
 *  rows live in a collapsed "Retired" section. Default rows sort first inside
 *  a section, then the server order; sections longer than SETTINGS_MODELS_PAGE
 *  paginate. Collapsed sections render nothing below their header. */
function settingsModelRows(c) {
  const cliId = c.id;
  const models = c.models || [];
  const live = models.filter((m) => !m.retired);
  const free = live.filter((m) => m.free);
  const paid = live.filter((m) => !m.free);
  const retired = models.filter((m) => m.retired);

  const defs = [];
  if (free.length > 0 && paid.length > 0) {
    defs.push({ id: 'free', title: 'Free', rows: free, defaultOpen: true });
    defs.push({ id: 'paid', title: 'Paid', rows: paid, defaultOpen: false });
  } else if (live.length > 0) {
    defs.push({ id: 'live', title: 'Models', rows: live, defaultOpen: true });
  }
  if (retired.length > 0) {
    defs.push({ id: 'retired', title: 'Retired', rows: retired, defaultOpen: false });
  }

  const wrap = h('div', { class: 'settings-sections' });
  for (const def of defs) {
    const open = settingsSectionIsOpen(cliId, def.id, def.defaultOpen);
    const mapKey = cliId + ':' + def.id;
    const section = h('section', {
      class: 'settings-section',
      dataset: { section: def.id, open: open ? '1' : '0' },
    });
    // The head is a container: the title/chevron button collapses the section,
    // and (Free/Paid only) a tri-state master knob flips every live row at once.
    const head = h('div', { class: 'settings-section-head' });
    head.appendChild(h('button', {
      class: 'settings-section-toggle',
      type: 'button',
      'aria-expanded': open ? 'true' : 'false',
      'aria-label': def.title + ', ' + def.rows.length + ', ' + (open ? 'expanded' : 'collapsed'),
      onclick: () => {
        const now = settingsSectionIsOpen(cliId, def.id, def.defaultOpen);
        state.settingsSectionOpen.set(mapKey, !now);
        renderSettingsBody();
      },
    },
      h('span', null, def.title),
      // The price shorthand's key, stated once where the prices start: a
      // chip's "$3/$15" is input/output USD per 1M tokens.
      def.id !== 'retired' && def.rows.some((m) => !m.free && m.price)
        ? h('span', { class: 'settings-section-unit' }, 'per 1M tokens, in/out') : null,
      h('span', { class: 'settings-section-count' }, String(def.rows.length)),
      settingsChevron()));
    if (def.id === 'free' || def.id === 'paid') {
      const groupState = settingsGroupState(c, def.rows);
      head.appendChild(h('button', {
        class: 'settings-group-toggle',
        type: 'button',
        role: 'checkbox',
        'aria-checked': groupState === 'all' ? 'true' : groupState === 'mixed' ? 'mixed' : 'false',
        'aria-label': 'All ' + def.title + ' models',
        onclick: (ev) => { ev.stopPropagation(); settingsToggleModelGroup(c, def.rows); },
      }));
    }
    section.appendChild(head);
    if (open) {
      if (def.id === 'retired') {
        // Retired rows stay per-model (M1 groups only live rows).
        const ordered = def.rows.slice().sort((a, b) => (b.def ? 1 : 0) - (a.def ? 1 : 0));
        const slice = settingsPageSlice(ordered.length,
          state.settingsSectionPage.get(mapKey) || 0, SETTINGS_MODELS_PAGE);
        const ul = h('ul', { class: 'settings-models' });
        for (const m of ordered.slice(slice.start, slice.end)) {
          ul.appendChild(settingsModelRetiredRow(c, m));
        }
        section.appendChild(ul);
        if (ordered.length > SETTINGS_MODELS_PAGE) {
          section.appendChild(settingsPager(mapKey, slice, ordered.length));
        }
      } else {
        // Live sections (M1): group effort variants into one row per base
        // model. A search query matching the base name or any member id keeps
        // the whole group; a group with one member renders exactly as today.
        // Fusion combinations never join the groups: they collapse into ONE
        // block under the list (settingsFusionBlock).
        const fusion = def.rows.filter((m) => m.family === 'Fusion');
        const rest = fusion.length > 0 ? def.rows.filter((m) => m.family !== 'Fusion') : def.rows;
        let groups = settingsModelGroups(c, rest);
        const q = state.settingsQuery.trim().toLowerCase();
        if (q) {
          groups = groups.filter((g) => {
            const disp = modelDisplay(c.id, g.base);
            const baseTexts = [g.base, disp.name];
            if (baseTexts.some((t) => t && t.toLowerCase().includes(q))) return true;
            return g.members.some((m) =>
              m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q));
          });
        }
        const ordered = groups.slice().sort((a, b) =>
          (b.members.some((m) => m.def) ? 1 : 0) - (a.members.some((m) => m.def) ? 1 : 0));
        const slice = settingsPageSlice(ordered.length,
          state.settingsSectionPage.get(mapKey) || 0, SETTINGS_MODELS_PAGE);
        // Price grid: columns from the WHOLE section (not the page or the
        // search hits), so they never shift while paging or filtering.
        const gridCols = settingsPriceGridColumns(c, settingsModelGroups(c, rest));
        if (gridCols) {
          // Single-price models first, then the effort rows under ONE heading
          // (stable inside each part).
          ordered.sort((a, b) => (settingsGroupHasEffort(c, a) ? 1 : 0) - (settingsGroupHasEffort(c, b) ? 1 : 0));
        }
        const pageGroups = ordered.slice(slice.start, slice.end);
        const ul = h('ul', { class: 'settings-models' });
        if (gridCols) {
          // Single-price models as plain rows; models priced per effort in
          // the price table under them.
          for (const g of pageGroups) {
            if (!settingsGroupHasEffort(c, g)) ul.appendChild(settingsSinglePriceRow(c, g));
          }
          section.appendChild(ul);
          const tableGroups = pageGroups.filter((g) => settingsGroupHasEffort(c, g));
          if (tableGroups.length > 0) section.appendChild(settingsPriceTable(c, tableGroups, gridCols));
        } else {
          for (const g of pageGroups) {
            ul.appendChild(g.members.length === 1 ? settingsModelRow(c, g.members[0])
              : settingsModelGroupRow(c, g));
          }
          section.appendChild(ul);
        }
        if (ordered.length > SETTINGS_MODELS_PAGE) {
          section.appendChild(settingsPager(mapKey, slice, ordered.length));
        }
        if (fusion.length > 0) {
          const fusionBlock = settingsFusionBlock(c, def, fusion);
          if (fusionBlock) section.appendChild(fusionBlock);
        }
      }
    }
    wrap.appendChild(section);
  }
  return wrap;
}

/** Toggle a CLI on/off — PATCH immediately, optimistic update with rollback. */
function settingsToggleCli(c) {
  const nowOn = settingsCliEnabled(c);
  const key = c.id;
  c.enabled = !nowOn;
  for (const m of c.models || []) m.enabled = !nowOn;
  renderSettingsBody();
  settingsPatch({ cli: { [key]: !nowOn } }, () => {
    c.enabled = nowOn;
    for (const m of c.models || []) m.enabled = nowOn;
    renderSettingsBody();
  });
}

/** Toggle a single model on/off — PATCH immediately, optimistic rollback.
 *  The PATCH covers every folded key (m.keys: context variants and aliases
 *  collapse onto the visible row) so a disabled model is disabled everywhere. */
function settingsToggleModel(c, m) {
  const nowOn = settingsModelEnabled(c, m);
  m.enabled = !nowOn;
  renderSettingsBody();
  const patch = {};
  for (const k of (m.keys && m.keys.length ? m.keys : [m.key])) patch[k] = !nowOn;
  settingsPatch({ model: patch }, () => {
    m.enabled = nowOn;
    renderSettingsBody();
  });
}

/** Master knob for a Free/Paid section: one tap flips every live row in the
 *  group. All-on ⇒ turn the group OFF; all-off or mixed ⇒ turn it ON (the
 *  standard select-all semantics: indeterminate resolves to all-on). Turning a
 *  group ON while its assistant's master switch is off ALSO flips that switch
 *  — otherwise the rows would stay visibly off and the knob would lie. */
function settingsToggleModelGroup(c, rows) {
  const turnOn = settingsGroupState(c, rows) !== 'all';
  const prevCli = c.enabled;
  const prev = rows.map((m) => m.enabled);
  const cliWasOff = !settingsCliEnabled(c);
  if (turnOn && cliWasOff) c.enabled = true;
  for (const m of rows) m.enabled = turnOn;
  renderSettingsBody();
  const patch = {};
  for (const m of rows) {
    for (const k of (m.keys && m.keys.length ? m.keys : [m.key])) patch[k] = turnOn;
  }
  const body = { model: patch };
  if (turnOn && cliWasOff) body.cli = { [c.id]: true };
  settingsPatch(body, () => {
    c.enabled = prevCli;
    rows.forEach((m, i) => { m.enabled = prev[i]; });
    renderSettingsBody();
  });
}

/** The no-auto-helper save guard's warning off a rejected PATCH (409
 *  `no_auto_helper`), or null for any other failure. The server's warning text
 *  rides e.body (set by api() on every JSON error). */
function settingsNoAutoHelperWarning(e) {
  if (!e || e.status !== 409 || !e.body || e.body.error !== 'no_auto_helper') return null;
  return typeof e.body.warning === 'string' && e.body.warning ? e.body.warning : null;
}

/** PATCH /api/v1/settings/models with `toggles` (only changed fields). On
 *  failure, runs `rollback()` to revert the optimistic DOM change. The server
 *  answers `{ ok, changed, ...snapshot }` — on ok, adopt its snapshot so the
 *  display matches the persisted prefs; ids are stable so `state.settingsOpen`
 *  survives re-render.
 *  When the server answers 409 `no_auto_helper` (this change would leave no
 *  helper that can take tasks on its own), show its warning in a confirm and
 *  re-send with `confirm_no_auto_helper: true` if the operator agrees —
 *  otherwise just roll back. */
async function settingsPatch(toggles, rollback) {
  try {
    const res = await api('/settings/models', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toggles),
    });
    // Adopt the server's response snapshot; ids are stable so settingsOpen keys
    // carry through the re-render. On failure the rollback closure reverts the
    // DOM to the pre-toggle state.
    if (res && res.ok) {
      state.settingsModels = adaptSettingsSnapshot(res);
      renderSettingsBody();
    }
  } catch (e) {
    const noAutoWarning = settingsNoAutoHelperWarning(e);
    if (noAutoWarning !== null) {
      let saveAnyway = false;
      if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        saveAnyway = window.confirm(noAutoWarning + '\n\nSave anyway?');
      }
      if (saveAnyway) {
        await settingsPatch(Object.assign({}, toggles, { confirm_no_auto_helper: true }), rollback);
        return;
      }
      if (rollback) rollback();
      return;
    }
    if (rollback) rollback();
    if (e.status === 401 || e.status === 0) return;
    showNotice('Could not update settings: ' + (e.message || 'retry'));
  }
}

/** "Turn everything on" — resets all CLIs and models to enabled. */
function settingsResetAll() {
  for (const c of state.settingsModels || []) {
    c.enabled = true;
    for (const m of c.models || []) m.enabled = true;
  }
  state.settingsOpen = new Set();
  state.settingsSectionOpen.clear();
  state.settingsSectionPage.clear();
  state.settingsQuery = '';
  state.settingsOnlyOff = false;
  settingsResetFacets();
  renderSettingsBody();
  settingsPatch({}, () => {});
}

/** Loads GET /settings/models; re-renders the body on success or shows an
 *  error line. `force` bypasses the cached payload. */
async function loadSettings(force) {
  if (state.settingsModels && !force && !state.settingsError) { renderSettingsBody(); return; }
  // Only the Models page (and the index, which renders it) needs this payload
  // (~1 s server-side, longer when the connection queue is busy). Every other
  // section — About above all — paints at once and is never replaced by a
  // loading line or re-rendered when the models arrive (2026-11-23).
  const needsModels = state.settingsSubview === 'index' || state.settingsSubview === 'models';
  if (needsModels) settingsShellBody('loading');
  try {
    const body = await api('/settings/models');
    if (state.view !== 'settings') return;
    state.settingsModels = adaptSettingsSnapshot(body);
    state.settingsError = null;
    if (state.settingsSubview === 'index' || state.settingsSubview === 'models') renderSettingsBody();
  } catch (e) {
    if (e.status === 401 || e.status === 0) return;
    if (state.view !== 'settings') return;
    state.settingsError = e.message || 'load failed';
    if (state.settingsSubview === 'index' || state.settingsSubview === 'models') renderSettingsBody();
  }
}

/** Replace the settings pane body in place (used by loadSettings for the
 *  loading state, and by renderSettingsBody). */
function settingsShellBody(replacement) {
  const pane = document.querySelector('.settings-pane');
  if (!pane) return;
  if (replacement === 'loading') {
    pane.replaceChildren(h('p', { class: 'meta', 'aria-live': 'polite' }, 'Loading…'));
  }
}

/** Re-render the settings body (called after state changes). */
function renderSettingsBody() {
  const pane = document.querySelector('.settings-pane');
  if (!pane) return;
  pane.replaceChildren(settingsPaneContent(state.settingsSubview));
}

// ---------------------------------------------------------------------------
// Health (wp2-doctor-ui): doctor status + "Run the doctor" in Settings.
// ---------------------------------------------------------------------------

let doctorPollTimer = null;
let doctorLastLoadMs = 0;

/** Extract the verdict key from a "VERDICT: <KEY> …" line (server-parsed
 *  report; anything unparseable → null). */
function doctorVerdictKey(verdict) {
  const m = /VERDICT:\s*(HEALTHY|FIXED|DEGRADED|BLOCKED)/.exec(verdict || '');
  return m ? m[1] : null;
}

/** Plain-language status line for a verdict key — the same words the server
 *  puts in the inbox card (src/doctor.ts doctorStatusLine). */
function doctorVerdictLabel(key) {
  if (key === 'HEALTHY') return 'All clear';
  if (key === 'FIXED') return 'Fixed automatically';
  if (key === 'DEGRADED') return 'Needs your decision';
  if (key === 'BLOCKED') return 'Could not finish';
  return 'Finished';
}

/** Fetch GET /doctor/status; store on state.doctorStatus + error; re-arm the
 *  60 s refresh while a run is active. */
async function loadDoctorStatus() {
  if (state.view !== 'settings' || state.settingsSubview !== 'health') return;
  doctorLastLoadMs = Date.now();
  try {
    state.doctorError = null;
    state.doctorStatus = await api('/doctor/status');
  } catch (e) {
    if (e.status === 401 || e.status === 0) return;
    state.doctorError = e.message || 'status unavailable';
    state.doctorStatus = null;
  }
  renderSettingsBody();
  if (doctorPollTimer !== null) {
    clearTimeout(doctorPollTimer);
    doctorPollTimer = null;
  }
  if (state.doctorStatus && state.doctorStatus.running) {
    doctorPollTimer = setTimeout(() => {
      doctorPollTimer = null;
      loadDoctorStatus();
    }, 60000);
  }
}

/** Poll trigger called from the pane render — rate-limited so the
 *  render → load → render cycle settles (a load started under 5 s ago skips). */
function ensureDoctorStatusFresh() {
  if (Date.now() - doctorLastLoadMs < 5000) return;
  loadDoctorStatus();
}

/** POST /doctor/run — 202 shows the running state; 409 shows the SAME running
 *  state (the follow-up status load carries the already-running lock's earlier
 *  startedAt — api() does not surface error bodies); 503 = not installed. */
async function runDoctor() {
  try {
    const res = await api('/doctor/run', { method: 'POST' });
    state.doctorError = null;
    state.doctorStatus = { running: true, startedAt: res && res.startedAt };
  } catch (e) {
    if (e.status === 401 || e.status === 0) return;
    if (e.status === 503) {
      state.doctorError = "The doctor isn't installed on this device's assistant yet.";
      renderSettingsBody();
      return;
    }
    if (e.status !== 409) {
      state.doctorError = e.message || 'Could not start the doctor.';
    }
  }
  renderSettingsBody();
  loadDoctorStatus();
}

/** The inbox card's rendering, shared with View last report: title, the plain
 *  summary as paragraphs, then the mapped status line. The server-delivered
 *  card carries the same copy through task_complete.py --create. */
function doctorReportCard(lastRun) {
  const key = doctorVerdictKey(lastRun.verdict);
  const paragraphs = String(lastRun.plainSummary || '')
    .split(/\n\s*\n/)
    .filter((p) => p.trim() !== '');
  return h('div', { class: 'health-report' },
    h('div', { class: 'health-report-title' }, 'Doctor finished — what it found'),
    paragraphs.map((p) => h('p', { class: 'health-report-p' }, p)),
    h('div', { class: 'health-report-status' }, doctorVerdictLabel(key)));
}

/** Status card: the brief's status line, the running state while a run is
 *  live, or the not-installed / never-run copy. */
function settingsHealthStatus() {
  if (state.doctorError) {
    return h('div', { class: 'health-card' },
      h('p', { class: 'health-excerpt' }, state.doctorError));
  }
  const s = state.doctorStatus;
  if (s && s.running) {
    return h('div', { class: 'health-card' },
      h('div', { class: 'health-card-head' },
        h('span', { class: 'health-chip health-chip-running' }, 'Running')),
      h('p', { class: 'health-excerpt' },
        'Doctor is running — usually 10–15 minutes. The result will appear in your inbox.'));
  }
  const last = s && s.lastRun;
  if (!last) {
    return h('div', { class: 'health-card' },
      h('p', { class: 'health-excerpt' }, 'Never run'));
  }
  const key = doctorVerdictKey(last.verdict);
  const line = 'Last checked ' + relativeTime(last.finishedAt) + ' — ' +
    (key === 'HEALTHY' || key === 'FIXED' ? 'All clear'
      : key === 'DEGRADED' ? 'Attention needed'
        : key === 'BLOCKED' ? 'Could not run'
          : 'result unknown');
  return h('div', { class: 'health-card' },
    h('p', { class: 'health-excerpt' }, line));
}

/** Primary "Run the doctor" + secondary "View last report" (only when a last
 *  run exists to show). */
function settingsHealthActions() {
  const running = !!(state.doctorStatus && state.doctorStatus.running);
  return h('div', { class: 'health-actions' },
    h('button', {
      class: 'act act-primary', type: 'button',
      onclick: () => runDoctor(),
      disabled: running,
    }, 'Run the doctor'),
    state.doctorStatus && state.doctorStatus.lastRun
      ? h('button', {
        class: 'act act-quiet', type: 'button',
        onclick: () => {
          state.doctorReportOpen = !state.doctorReportOpen;
          renderSettingsBody();
        },
      }, state.doctorReportOpen ? 'Hide last report' : 'View last report')
      : null);
}

/** The last run's card content, rendered inline (same component as the inbox
 *  card): absent unless opened. */
function settingsHealthReport() {
  if (!state.doctorReportOpen || !state.doctorStatus || !state.doctorStatus.lastRun) return null;
  return doctorReportCard(state.doctorStatus.lastRun);
}

/** Dictation bubble toggle row — only visible when the native bridge exposes
 *  the dictationBubbleEnabled/Enabled/setEnabled functions (i.e. the Android
 *  wrapper with the dictation bubble feature). Uses the exact copy from the
 *  spec: title "Dictation bubble", sub "Floating mic button you can use while
 *  typing in other apps". Tap calls setDictationBubbleEnabled and re-renders
 *  from the returned value; a false-when-on return shows the overlay-permission
 *  hint. Guarded-init: no new top-level browser API call; tokens only. */
function settingsDictationBubbleRow() {
  if (!nativeBridgeHas('dictationBubbleEnabled')) {
    return null;
  }

  // 2.0.5: the state rides the ticket; the cached answer fills in and
  // re-renders once native replies (no-change answers never loop).
  const enabled = nativeSyncValue(nativeBridgeCall('dictationBubbleEnabled', []), 'vi:dictation-bubble', false, renderSettingsBody) === true;
  const hintKey = 'dictation-bubble-hint';
  const showHint = state.settingsHints?.includes(hintKey) === true;

  const row = h('div', { class: 'health-card dictation-bubble-row' },
    h('div', { class: 'dictation-bubble-main' },
      h('div', { class: 'dictation-bubble-title' }, 'Dictation bubble'),
      h('div', { class: 'dictation-bubble-sub meta' }, 'Floating mic button you can use while typing in other apps')),
    h('div', { class: 'dictation-bubble-toggle' },
      settingsSwitch(enabled, () => {
        const requestedOn = !enabled;
        // 2.0.4 answers sync, 2.0.5 answers on the ticket — one handler.
        Promise.resolve(nativeBridgeCall('setDictationBubbleEnabled', [requestedOn])).then((result) => {
          // The locally known answer goes straight into the sync cache so the
          // re-render below reads the new state, not the stale one.
          nativeCacheValue('vi:dictation-bubble', result === false ? false : requestedOn);
          if (requestedOn && result === false) {
            state.settingsHints = state.settingsHints || [];
            if (!state.settingsHints.includes(hintKey)) state.settingsHints.push(hintKey);
          } else {
            if (state.settingsHints?.includes(hintKey)) {
              state.settingsHints = state.settingsHints.filter((h) => h !== hintKey);
            }
          }
          renderSettingsBody();
        }).catch(() => { /* a refused answer leaves the toggle as it was */ });
      })));

  if (showHint) {
    row.appendChild(h('div', { class: 'dictation-bubble-hint meta' }, "Allow 'Display over other apps' first"));
  }

  return row;
}

/** App version row — only visible when the native bridge exposes
 *  the appVersion() function (i.e. the Android wrapper). Uses the
 *  health-card row classes; sub-line class 'meta'. */
function settingsAppVersionRow() {
  if (!nativeBridgeHas('appVersion')) {
    return null;
  }

  // 2.0.5: the version rides the ticket; the cached answer fills in and
  // re-renders once native replies (no-change answers never loop).
  const version = nativeSyncValue(nativeBridgeCall('appVersion', []), 'vi:app-version', '', renderSettingsBody);
  if (!version) {
    return null;
  }

  return h('div', { class: 'health-card' },
    h('div', { class: 'meta' }, 'App version'),
    h('div', { class: 'meta' }, version));
}

/** Render the Health section content. */
function settingsHealthPane() {
  ensureDoctorStatusFresh();
  return h('div', { class: 'health-root' },
    settingsHealthStatus(),
    settingsHealthActions(),
    settingsHealthReport(),
    settingsDictationBubbleRow(),
    settingsAppVersionRow());
}

// ---------------------------------------------------------------------------
// Settings → Passwords (2026-11-09)
// ---------------------------------------------------------------------------
// The only place a saved password can be seen. A revealed value lives ONLY in
// its card's DOM: never in `state`, localStorage, IndexedDB or the URL. It is
// removed again after 30 seconds, when the page is hidden, and whenever the
// settings section or the view changes (passwordsHideAll).

/** D7 (cloud-gateway contract 11): the server word for "this surface needs the private
 *  network" — twin of routes.ts PRIVATE_NETWORK_REQUIRED (pinned by relay-privilege-shell.test.ts). */
const PRIVATE_NETWORK_REQUIRED = 'private network required';
const PRIVATE_NETWORK_COPY = 'Passwords and login codes open only over your private connection. Turn on Tailscale, then open this page again.';
function isPrivateNetworkRefusal(e) { return Boolean(e && e.status === 403 && e.serverError === PRIVATE_NETWORK_REQUIRED); }

const PASSWORDS_AUTO_HIDE_MS = 30000;
const passwordsHiders = new Set();
let passwordsEpoch = 0;
let passwordsVisBound = false;

function passwordsHideAll() {
  passwordsEpoch++;
  totpStopPolling(); // leaving the view or section also stops the codes poll
  for (const hide of Array.from(passwordsHiders)) hide();
}

function passwordsBindVisibility() {
  if (passwordsVisBound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  passwordsVisBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) passwordsHideAll();
  });
}

function passwordsFirstSentence(note) {
  const t = String(note || '').trim();
  if (!t) return '';
  const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(t);
  return m ? m[0] : t;
}

function passwordsUpdatedLabel(iso) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : 'Updated ' + d.toLocaleDateString();
}

/** A saved field's name as plain words ("recovery_phrase" -> "Recovery phrase"). */
function passwordsLabel(name) {
  const t = String(name).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : String(name);
}

/** One label/value row with its own Copy button. */
function passwordsValueRow(label, value) {
  return h('div', { class: 'pw-row' },
    h('span', { class: 'pw-label meta' }, passwordsLabel(label)),
    h('span', { class: 'pw-value' }, value),
    h('button', {
      class: 'act act-quiet', type: 'button',
      onclick: () => {
        const clip = typeof navigator !== 'undefined' ? navigator.clipboard : null;
        if (!clip || typeof clip.writeText !== 'function') { showNotice("Couldn't copy. Select it and copy by hand."); return; }
        clip.writeText(value).then(
          () => showNotice('Copied.'),
          () => showNotice("Couldn't copy. Select it and copy by hand."));
      },
    }, 'Copy'));
}

function passwordsCard(entry) {
  const slot = h('div', { class: 'pw-reveal' });
  let timer = null;
  let busy = false;
  const showBtn = h('button', { class: 'act act-quiet', type: 'button', onclick: () => reveal() }, 'Show');
  const hide = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    passwordsHiders.delete(hide);
    slot.replaceChildren();
    showBtn.hidden = false;
  };
  async function reveal() {
    if (busy) return;
    busy = true;
    const epoch = passwordsEpoch;
    try {
      const res = await api('/settings/passwords/' + encodeURIComponent(entry.service) + '/reveal', { method: 'POST' });
      if (epoch !== passwordsEpoch) return; // the page moved on while we waited
      const rows = [];
      if (res && typeof res.password === 'string') rows.push(passwordsValueRow('Password', res.password));
      const fields = res && res.fields && typeof res.fields === 'object' ? res.fields : {};
      for (const k of Object.keys(fields)) {
        if (typeof fields[k] === 'string') rows.push(passwordsValueRow(k, fields[k]));
      }
      if (rows.length === 0) rows.push(h('p', { class: 'meta' }, 'Nothing is saved for this one.'));
      slot.replaceChildren(...rows,
        h('div', { class: 'pw-actions' },
          h('button', { class: 'act act-quiet', type: 'button', onclick: hide }, 'Hide')));
      showBtn.hidden = true;
      passwordsBindVisibility();
      passwordsHiders.add(hide);
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(hide, PASSWORDS_AUTO_HIDE_MS);
    } catch (e) {
      showNotice(isPrivateNetworkRefusal(e) ? PRIVATE_NETWORK_COPY : "Couldn't show this password. Try again.");
    } finally {
      busy = false;
    }
  }
  const note = passwordsFirstSentence(entry.note);
  const updated = passwordsUpdatedLabel(entry.updated_at);
  return h('div', { class: 'pw-card' },
    h('div', { class: 'pw-head' },
      h('div', { class: 'pw-id' },
        h('div', { class: 'pw-name' }, entry.service),
        entry.username ? h('div', { class: 'pw-user meta' }, entry.username) : null,
        note ? h('div', { class: 'pw-note meta' }, note) : null,
        updated ? h('div', { class: 'pw-updated meta' }, updated) : null),
      showBtn),
    slot);
}

function settingsPasswordsPane() {
  const totpSlot = h('div', { class: 'totp-slot' });
  const root = h('div', { class: 'pw-pane' }, h('p', { class: 'meta' }, 'Loading…'));
  let totpBegun = false;
  const genAtStart = totpPollGen;
  async function load() {
    const loading = [h('p', { class: 'meta' }, 'Loading…')];
    if (totpBegun) loading.push(totpSlot); // a retry keeps the mounted codes block
    root.replaceChildren(...loading);
    try {
      const body = await api('/settings/passwords');
      const entries = body && Array.isArray(body.entries) ? body.entries : [];
      if (entries.length === 0) {
        root.replaceChildren(emptyBlock('No saved passwords', 'Passwords the assistant saves for you will appear here.'), totpSlot);
        return;
      }
      root.replaceChildren(...entries.map((e) => passwordsCard(e)), totpSlot);
    } catch (e) {
      if (isPrivateNetworkRefusal(e)) {
        // D7: over the relay this is permanent for the session — say so plainly,
        // offer no retry that would just hammer the 403.
        root.replaceChildren(h('div', { class: 'settings-error' },
          h('p', { class: 'meta' }, PRIVATE_NETWORK_COPY)), totpSlot);
      } else {
        root.replaceChildren(h('div', { class: 'settings-error' },
          h('p', { class: 'meta' }, "Couldn't load your passwords. Try again."),
          h('button', { class: 'act act-quiet', type: 'button', onclick: () => load() }, 'Try again')), totpSlot);
      }
    }
  }
  load().then(() => {
    // The codes block starts only once the list above has settled, so the
    // pane's first paint stays the plain Loading state; and only if the pane
    // is still the live one (a view or section change in between stops it).
    if (!totpBegun && totpPollGen === genAtStart) {
      totpBegun = true;
      beginTotpSection(totpSlot);
    }
  });
  return root;
}

// ---------------------------------------------------------------------------
// Settings → Passwords: TOTP login codes (2026-11-12, voice task vi-d4dfcf7ed163)
// ---------------------------------------------------------------------------
// The pane shows the live 6-digit codes for saved logins that carry one. The
// client renders CODES ONLY: GET /api/v1/settings/totp never sends a secret
// (server read model: src/settings-totp.ts). While the pane is open, codes
// refresh on a ~5 s poll and the countdown ticks locally every second; a code
// whose window runs out refetches immediately, so the next code rolls in by
// itself. The poll dies through passwordsHideAll — the same funnel that wipes
// shown passwords on any view or section change — or as soon as a newer pane
// takes over. Timers are unref'd in Node test sandboxes so a leftover chain
// never keeps a test process alive.

const TOTP_POLL_TICKS = 5; // ~5 s between refreshes on the 1 s local tick
let totpPollGen = 0;

function totpStopPolling() {
  totpPollGen++; // every scheduled tick with an older generation just exits
}

/** "123456" reads as "123 456". */
function totpCodeParts(code) {
  const d = String(code || '');
  return /^\d{6}$/.test(d) ? d.slice(0, 3) + ' ' + d.slice(3) : d;
}

function totpCopyCode(value) {
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : null;
  if (!clip || typeof clip.writeText !== 'function') { showNotice("Couldn't copy. Select it and copy by hand."); return; }
  clip.writeText(value).then(
    () => showNotice('Copied.'),
    () => showNotice("Couldn't copy. Select it and copy by hand."));
}

/** One account card: service + username, the big copy-tappable code, and a
 *  countdown (seconds + depleting bar). The code's tap copies the raw digits. */
function totpCard(acct) {
  let secs = Number(acct.seconds_remaining) || 0;
  const state = { expired: false };
  const secLabel = h('span', { class: 'totp-secs meta' }, secs + 's');
  const barFill = h('span', { class: 'totp-bar-fill', style: { width: Math.max(0, Math.min(100, (secs / 30) * 100)) + '%' } });
  const el = h('div', { class: 'pw-card totp-card' },
    h('div', { class: 'pw-head' },
      h('div', { class: 'pw-id' },
        h('div', { class: 'pw-name' }, acct.service),
        acct.username ? h('div', { class: 'pw-user meta' }, acct.username) : null),
      h('button', {
        class: 'act act-quiet totp-code', type: 'button',
        'aria-label': 'Copy the login code for ' + acct.service,
        onclick: () => totpCopyCode(String(acct.code)),
      }, totpCodeParts(acct.code))),
    h('div', { class: 'totp-countdown' }, barFill, secLabel));
  return {
    el,
    isExpired: () => state.expired,
    tick() {
      if (state.expired) return;
      secs -= 1;
      if (secs <= 0) { state.expired = true; return; }
      secLabel.replaceChildren(secs + 's');
      Object.assign(barFill.style, { width: Math.max(0, Math.min(100, (secs / 30) * 100)) + '%' });
    },
  };
}

/** The Login codes block, mounted into `slot`. Polls until the generation it
 *  captured is superseded (a newer pane, or passwordsHideAll on any view or
 *  section change). */
function beginTotpSection(slot) {
  const gen = ++totpPollGen;
  const cardsBox = h('div', { class: 'totp-cards' });
  const errorSlot = h('p', { class: 'meta totp-error', 'aria-live': 'polite' });
  const status = h('p', { class: 'meta totp-status' });
  slot.replaceChildren(h('div', { class: 'totp-section' },
    h('span', { class: 'list-block-title' }, 'Login codes'),
    errorSlot, status, cardsBox));
  let cards = [];
  let ticksSinceFetch = 0;
  let stopped = false; // a relay refusal is permanent for this pane — the poll stops

  function renderCards() {
    cardsBox.replaceChildren(...cards.map((c) => c.el));
  }

  async function fetchCodes() {
    ticksSinceFetch = 0;
    try {
      const body = await api('/settings/totp');
      if (gen !== totpPollGen) return;
      const accounts = body && Array.isArray(body.accounts) ? body.accounts : [];
      errorSlot.replaceChildren();
      if (accounts.length === 0) {
        cards = [];
        status.replaceChildren('No TOTP entries. Logins saved with a one-time code show it here.');
      } else {
        status.replaceChildren();
        cards = accounts.map((a) => totpCard(a));
      }
    } catch (e) {
      if (gen !== totpPollGen) return;
      cards = [];
      status.replaceChildren();
      errorSlot.replaceChildren(isPrivateNetworkRefusal(e)
        ? PRIVATE_NETWORK_COPY
        : "Couldn't load the login codes. Trying again shortly.");
      if (isPrivateNetworkRefusal(e)) stopped = true;
    }
    renderCards();
  }

  function tick() {
    if (gen !== totpPollGen || stopped) return; // the pane is gone (or the relay refusal killed the poll) — let the chain die
    ticksSinceFetch += 1;
    for (const c of cards) c.tick();
    if (ticksSinceFetch >= TOTP_POLL_TICKS || cards.some((c) => c.isExpired())) fetchCodes();
    const t = setTimeout(tick, 1000);
    if (t && typeof t.unref === 'function') t.unref(); // never pin a test process open
  }

  fetchCodes();
  const t = setTimeout(tick, 1000);
  if (t && typeof t.unref === 'function') t.unref();
}

// ---------------------------------------------------------------------------
// Desktop master-detail split (UI redesign phase 2)
// ---------------------------------------------------------------------------

/** The split's breakpoint source of truth. Guarded init: whole-app sandboxes
 *  (worklog-steps vm) stub window WITHOUT matchMedia — a bare call would throw
 *  at eval time. In any real browser matchMedia exists and this is plain
 *  window.matchMedia('(min-width: 1024px)'). */
const splitMedia = typeof window.matchMedia === 'function'
  ? window.matchMedia('(min-width: 1024px)')
  : { matches: false, addEventListener() { /* sandbox shim */ } };

function isSplitViewport() {
  return splitMedia.matches;
}

/** The split list scrolls its own pane, so the list-render hold reads the
 *  pane's scrollTop there; no pane (phone) reads window.scrollY as before. */
function listScrollTop() {
  const pane = document.getElementById('split-list');
  return pane ? pane.scrollTop : window.scrollY;
}

/** The list view's content, exactly as showList has always built it. Both
 *  the phone path and the split's list pane render from this one builder. */
function listViewContent() {
  return h('div', null,
    h('div', { id: 'list-topbar-slot' }, topBar('Voice Inbox', 0)),
    h('div', { id: 'list-notif-slot' }),
    h('div', { id: 'list-notice-slot', 'aria-live': 'polite' }),
    renderTodoSection(),
    h('div', { class: 'rows', id: 'list-rows', 'aria-live': 'polite' }, notice('Loading…')),
    recordFooter(null));
}

/** The conversation view's skeleton, exactly as showConversation has
 *  always built it; both widths render from this one builder. */
function conversationSkeleton() {
  return h('div', null,
    backBar(null, 'All answers', () => history.back(), topNavActions(0, [h('span', { id: 'conv-notes-slot' })])),
    h('div', { id: 'conv-notice-slot', 'aria-live': 'polite' }),
    h('div', { id: 'conv-body', 'aria-live': 'polite' }, notice('Loading…')));
}

/** The right pane's resting state: no conversation selected. The record
 *  footer rides the pane — on desktop the list pane is never the input
 *  surface (its footer is CSS-suppressed in the split). */
function splitDetailEmpty() {
  return h('div', { class: 'split-detail-empty' },
    h('div', { class: 'split-detail-empty-inner' },
      micMark(28, 'currentColor', 0, 'tone-dim'),
      h('p', { class: 'split-detail-empty-title' }, 'Select a conversation'),
      h('p', { class: 'split-detail-empty-sub' },
        'Pick one on the left, or tap the mic below to start a new one.')),
    recordFooter(null));
}

function buildSplitShell() {
  const wrap = h('div', { class: 'split-wrap' },
    h('section', { class: 'split-list', id: 'split-list', 'aria-label': 'Conversations' }, listViewContent()),
    h('section', { class: 'split-detail', id: 'split-detail', 'aria-label': 'Conversation' }, splitDetailEmpty()));
  viewRoot().replaceChildren(wrap);
  document.getElementById('split-list').addEventListener('scroll', onListScroll, { passive: true });
  if (state.conversations.length) renderListBody();
  maybeRenderNotifBanner();
  return wrap;
}

/** The live list pane, building the shell first when a full-width view
 *  (archive/triage/system/kb) replaced it — rebuilt with data in hand,
 *  never a 'Loading…' list until the next poll. */
function ensureSplitShell() {
  const list = document.getElementById('split-list');
  if (list) return list;
  buildSplitShell();
  return document.getElementById('split-list');
}

/** Re-stamps the selected-row marker after an in-place detail swap. The
 *  rows are NOT rebuilt — the list keeps its scroll position. */
function markSelectedRow() {
  const pane = document.getElementById('split-list');
  if (!pane) return;
  pane.querySelectorAll('.row.row-current').forEach((el) => {
    el.classList.remove('row-current');
    el.removeAttribute('aria-current');
  });
  const id = state.conversationId;
  if (!id) return;
  const row = pane.querySelector('.row[data-conversation-id="' + id + '"]');
  if (row) {
    row.classList.add('row-current');
    row.setAttribute('aria-current', 'true');
  }
}

/** Crossing the 1024px breakpoint re-renders the active view so each side
 *  of the boundary runs its own DOM shape. Direct show* calls, never
 *  renderView: a window resize must not cancel a pending auto-navigate
 *  (renderView clears state.awaitRoute). Other views render identically
 *  at any width. */
function onSplitViewportChange() {
  if (state.view === 'list') showList();
  else if (state.view === 'conversation') showConversation(state.conversationId);
  else if (state.view === 'settings') showSettings(state.settingsSubview);
}

// ---------------------------------------------------------------------------
// Conversation view (E13)
// ---------------------------------------------------------------------------

function showConversation(id) {
  state.view = 'conversation';
  state.conversationId = id;
  state.conversation = null;
  state.foldOpenViewedAt = undefined; // fresh open => fresh fold snapshot
  state.foldOpen = null;              // ...and a fresh frozen fold set
  state.openScrolled = false;         // ...and one land-on-newest scroll
  state.signature = '';
  state.expandedRecaps.delete(id);
  state.recapPaging.delete(id);
  state.expandedTurns.clear();
  state.expandedAnswers.clear();
  state.expandedOriginals.clear();
  stopLiveWatch();
  resetLiveWatchDismissals(); // a fresh view session may re-show a closed pane
  if (isSplitViewport()) {
    ensureSplitShell();
    document.getElementById('split-detail').replaceChildren(conversationSkeleton());
    markSelectedRow();
  } else {
    viewRoot().replaceChildren(conversationSkeleton());
  }
  refreshConversation();
  startPolling();
  if (state.offline) showNotice('You appear to be offline — showing the last known state.');
  focusViewHeading();
}

/** The footer's `More actions` overflow trigger. Everything that used to
 * sit in the extras cluster besides stop — attach media/files, the
 * assistant-chat thread link, share — lives in this sheet (operator
 * 2026-09-15: five icon buttons + the absolutely-centred mic overfilled
 * the 375px row and wrapped under it; four extras still crossed the
 * mic's centred span).
 */
function moreActionsButton(conv) {
  return h('button', {
    class: 'linkish icon-btn', type: 'button',
    'aria-label': 'More actions', title: 'More actions',
    'aria-haspopup': 'dialog',
    onclick: () => openConversationActionsSheet(conv),
  }, '⋯');
}

/** Direct attach action for the conversation footer's idle state (voice task
 * vi-e3c6a25662ef, 2026-09-25: attach used to be reachable only through
 * `More actions`, unlike the list-page footer where it is a visible icon —
 * the operator flagged that as the action "dissolving" into the ⋯ button).
 * Opens the composer with its unrestricted file picker already up, which
 * accepts photos alongside documents in one dialog, so one icon covers both
 * without adding a second slot to the row's width budget. */
function attachButton(conv) {
  return h('button', {
    class: 'linkish icon-btn', type: 'button',
    'aria-label': 'Attach a file or photo', title: 'Attach a file or photo',
    onclick: () => openComposer({ continuesTaskId: conv.latest_task_id, steer: replySteerMode(conv), conv, picker: 'files' }),
  }, docIcon(18, 'currentColor'));
}

/**
 * The conversation footer's overflow sheet, in openShareSheet's idiom:
 * attach pickers (same-gesture via the composer's picker option), the
 * assistant-chat thread link, and share. Full-width .menu-row entries —
 * icon + label — not icon buttons.
 */
function openConversationActionsSheet(conv) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  const steer = replySteerMode(conv);
  const pillChildren = [h('span', { class: 'pill' }, 'Conversation')];
  pillChildren.push(h('span', { class: 'sheet-secondary' }, 'about ' + sheetTargetQuote(conv)));
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  const rows = [
    h('button', {
      class: 'menu-row', type: 'button',
      onclick: () => openComposer({ continuesTaskId: conv.latest_task_id, steer, conv, picker: 'media' }),
    }, imageIcon(18, 'currentColor'), h('span', {}, 'Attach photos or videos')),
    h('button', {
      class: 'menu-row', type: 'button',
      onclick: () => openComposer({ continuesTaskId: conv.latest_task_id, steer, conv, picker: 'files' }),
    }, docIcon(18, 'currentColor'), h('span', {}, 'Attach files')),
  ];
  if (steerableConversation(conv)) {
    rows.unshift(h('button', {
      class: 'menu-row', type: 'button',
      onclick: () => openComposer({ continuesTaskId: conv.latest_task_id, conv }),
    }, planeIcon(18, 'currentColor'), h('span', {}, 'Redirect')));
  }
  // Pinned conversations (2026-11-30): the same Pin / Unpin the row sheet offers.
  rows.push(pinMenuRow(conv));
  // Fork / Rename (2026-12-07): the same entries the row sheet offers.
  rows.push(forkMenuRow(conv));
  rows.push(renameMenuRow(conv));
  // Thread-level feedback from inside the conversation (2026-09-16): the same
  // sheet the list row's ⋯/long-press opens, about the conversation id.
  rows.push(h('button', {
    class: 'menu-row', type: 'button',
    onclick: () => openFeedbackSheet({ about: conv.conversation_id, title: conversationLines(conv).title }),
  }, flagIcon(18, 'currentColor'), h('span', {}, 'Give feedback')));
  rows.push(h('button', {
    class: 'menu-row', type: 'button',
    onclick: openShareSheet,
  }, shareIcon(18, 'currentColor'), h('span', {}, 'Share conversation')));
  if (typeof notesFeatureOn === 'function' && notesFeatureOn(conv)) {
    rows.push(h('button', {
      class: 'menu-row', type: 'button',
      onclick: () => { closeSheet(); openNotesSheet(conv, 'notes'); },
    }, notesIcon(18, 'currentColor'), h('span', {}, 'Notes and questions')));
  }
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Conversation actions', tabindex: '-1',
  },
    h('div', { class: 'pill-row' }, ...pillChildren),
    h('div', { class: 'menu-rows' }, ...rows));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
}

// ---------------------------------------------------------------------------
// Conversation Notes and the Ask side thread (2026-11-30, threadnotes WP-U).
// ONE sheet with two tabs: Notes (the conversation's notes, automatic and
// yours) and Ask (a side thread of questions about the conversation that
// never becomes part of it). Everything here renders only when the server
// sent `conv.notes` (notesFeatureOn); with the server feature off the UI is
// inert. The API is /conversations/:id/notes and /conversations/:id/asks.
// ---------------------------------------------------------------------------

/** The sheet's one state object; null while no notes sheet has been opened.
 *  `sheet` is the sheet element it belongs to — the sheet counts as open only
 *  while that element is still the live `sheetEl`. */
let notesSheetState = null;

/** True when the server sent the notes summary for this conversation. */
function notesFeatureOn(conv) {
  return !!(conv && conv.notes && typeof conv.notes.count === 'number');
}

/** A notebook glyph — the Notes and questions control. */
function notesIcon(size, tone) {
  return strokeIcon(size, tone, ['M4 4h14a2 2 0 0 1 2 2v14H6a2 2 0 0 1-2-2V4z', 'M8 9h8', 'M8 13h6']);
}

/** A bookmark — "Save to notes". */
function bookmarkIcon(size, tone) {
  return strokeIcon(size, tone, ['M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z']);
}

/** A pencil — "Edit note" in the read view. */
function notesPencilIcon(size, tone) {
  return strokeIcon(size, tone, ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z']);
}

/** A padlock — a locked note (the assistant never changes it). */
function notesLockIcon(size, tone) {
  return strokeIcon(size, tone, ['M5 11h14v10H5z', 'M8 11V7a4 4 0 0 1 8 0v4']);
}

/** Small glyphs of the notes panel (pin, trash, send arrow, chevron, info,
 *  chat bubble): one path table, drawn with the shared strokeIcon. */
const NOTES_GLYPHS = {
  pin: ['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'],
  trash: ['M3 6h18', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6', 'M10 11v6', 'M14 11v6'],
  send: ['M12 19V5', 'M5 12l7-7 7 7'],
  chevron: ['M9 6l6 6-6 6'],
  info: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z', 'M12 16v-4', 'M12 8h.01'],
  chat: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
  quote: ['M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z', 'M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z'],
};

function notesGlyph(name, size) {
  return strokeIcon(size, 'currentColor', NOTES_GLYPHS[name] || []);
}

/** The Notes and questions control with its count badge (hidden at 0).
 *  `variant` 'topbar' is the conversation top bar's button; 'act' is the
 *  newest answer's act-row button. Null when the feature is off. */
function notesButton(conv, variant) {
  if (!notesFeatureOn(conv)) return null;
  const count = conv.notes.count;
  const topbar = variant === 'topbar';
  return h('button', {
    class: topbar ? 'topbar-btn' : 'act act-quiet icon-btn',
    type: 'button',
    'aria-label': 'Notes and questions', title: 'Notes and questions',
    onclick: () => {
      if (notesSheetOpen() && notesSheetState.convId === conv.conversation_id) closeNotesPanel();
      else openNotesSheet(conv, 'notes');
    },
  },
    notesIcon(topbar ? 16 : 18, 'currentColor'),
    h('span', { class: 'notes-badge', hidden: count > 0 ? null : true }, String(count)));
}

/** The status line's words for a notes state word. */
function notesStatusText(word, updatedAt) {
  if (word === 'updating') return 'Updating…';
  if (word === 'ready') return 'Up to date' + (updatedAt ? ' · ' + relativeTime(updatedAt) : '');
  if (word === 'failed') return 'Couldn’t update';
  if (word === 'off') return 'Automatic notes are off';
  return 'Not filled in yet';
}

/** "Save to notes" on one answered turn; opens the editor pre-filled with
 *  the turn's summary. The data attribute is what "From this turn" scrolls to. */
function saveToNotesButton(task, conv) {
  if (!notesFeatureOn(conv)) return null;
  return h('button', {
    class: 'act act-quiet icon-btn', type: 'button',
    'aria-label': 'Save to notes', title: 'Save to notes',
    'data-notes-task': task.task_id,
    onclick: () => openNoteEditor(conv, { text: turnSummaryText(task), from: 'turn', taskId: task.task_id }),
  }, bookmarkIcon(18, 'currentColor'));
}

function notesApiPath(convId, tail) {
  return '/conversations/' + encodeURIComponent(convId) + '/' + tail;
}

/** A fresh idempotency key for one ask send. */
function notesRequestId() {
  if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  let out = '';
  for (let i = 0; i < 32; i++) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

/** The panel is open only while its own element is the live panel. It is
 *  NOT the shared sheet: no scrim, no focus trap, so the conversation behind
 *  stays scrollable and the operator can read it beside the notes. */
function notesSheetOpen() {
  return !!(notesSheetState && notesPanelEl && notesSheetState.sheet === notesPanelEl);
}

/** Bring the answered turn on screen. The panel stays open: reading the turn
 *  next to the notes is the point of docking it. */
function notesScrollToTurn(taskId) {
  const id = String(taskId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return;
  const el = document.querySelector('[data-notes-task="' + id + '"]');
  if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

/** An error the server worded for the operator, else the plain fallback. */
function notesErrorText(e, fallback) {
  return e && typeof e.serverError === 'string' && /^[A-Z].*\.$/.test(e.serverError) ? e.serverError : fallback;
}

/** The live docked panel element; null when closed. */
let notesPanelEl = null;
let notesPanelKeyHandler = null;
let notesPanelResizeHandler = null;
const NOTES_DOCK_VH_KEY = 'vi-notes-dock-vh';
const NOTES_DOCK_VH_MIN = 22;
const NOTES_DOCK_VH_MAX = 80;
const NOTES_DOCK_VH_DEFAULT = 42;

/** Wide layouts dock the panel as a right-hand column. */
function notesIsWide() {
  return typeof window !== 'undefined' && window.innerWidth >= 900;
}

function notesClampVh(vh) {
  const n = Number(vh);
  if (!Number.isFinite(n)) return NOTES_DOCK_VH_DEFAULT;
  return Math.min(NOTES_DOCK_VH_MAX, Math.max(NOTES_DOCK_VH_MIN, n));
}

function notesReadDockVh() {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(NOTES_DOCK_VH_KEY) : null;
    return raw === null ? NOTES_DOCK_VH_DEFAULT : notesClampVh(raw);
  } catch { return NOTES_DOCK_VH_DEFAULT; }
}

function notesSaveDockVh(vh) {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(NOTES_DOCK_VH_KEY, String(Math.round(vh))); } catch { /* private mode */ }
}

/** True while a text field has focus: on a phone that is when the on-screen keyboard is up. */
function notesKeyboardUp() {
  const a = typeof document !== 'undefined' ? document.activeElement : null;
  if (!a) return false;
  const tag = String(a.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || a.isContentEditable === true;
}

/** The stable height the dock's vh is measured against: the largest window.innerHeight seen at the current width. The on-screen keyboard
 *  shrinks innerHeight, and the panel must not shrink with it. A width change (rotation, fold) starts over, and so does a height
 *  shrink while no text field has focus and no keyboard shrink is in progress (split screen, a shorter desktop window: a real
 *  resize). A shrink with a field focused is the keyboard: it stays the cause (focus may move to a button first) until the height
 *  grows back. Kept on the sheet state. */
function notesRefHeight(st) {
  const w = window.innerWidth;
  const hgt = window.innerHeight;
  if (!st) return hgt;
  if (st.refW !== w || !(st.refH > 0)) { st.refW = w; st.refH = hgt; st.kbShrunk = false; }
  else if (hgt >= st.refH) { st.refH = hgt; st.kbShrunk = false; }
  else if (!st.kbShrunk) { if (notesKeyboardUp()) st.kbShrunk = true; else st.refH = hgt; }
  return st.refH;
}

/** Size and place the panel, and make room for it in the conversation:
 *  phone = hanging from the top, flush under the sticky top bar (measured, so
 *  it follows the bar's real height) with matching top padding on the scroll
 *  area; the record footer at the bottom is untouched. Wide = a right column,
 *  the page margin comes from the body class in styles.css. */
function notesDockLayout() {
  if (!notesPanelEl || typeof document === 'undefined' || !notesPanelEl.style) return;
  const st = notesSheetState;
  const root = typeof viewRoot === 'function' ? viewRoot() : null;
  const wide = notesIsWide();
  document.body.classList.toggle('notes-dock-wide', wide);
  document.body.classList.toggle('notes-dock-phone', !wide);
  if (wide) {
    notesPanelEl.style.height = '';
    notesPanelEl.style.top = '';
    notesPanelEl.style.bottom = '';
    notesDockPad(st, root, 0);
    return;
  }
  const barEl = document.querySelector('.topbar');
  const barH = barEl ? barEl.offsetHeight : 0;
  const vh = st && st.expanded ? NOTES_DOCK_VH_MAX : (st ? st.vh : NOTES_DOCK_VH_DEFAULT);
  const px = Math.min(Math.round(notesRefHeight(st) * notesClampVh(vh) / 100), Math.max(0, window.innerHeight - barH));
  notesPanelEl.style.top = barH + 'px';
  notesPanelEl.style.bottom = '';
  notesPanelEl.style.height = px + 'px';
  notesDockPad(st, root, px);
}

/** Set the conversation's top padding to `px` (0 = give it back), keeping the
 *  reader's place: when scrolled down, the added/removed space is scrolled by
 *  the same amount. The top bar pulls itself back up over the padding through
 *  the --notes-top-pad variable (styles.css), so only the content moves. */
function notesDockPad(st, root, px) {
  if (!root || !root.style) return;
  const prev = (st && st.padApplied) || 0;
  root.style.paddingTop = px ? px + 'px' : '';
  root.style.paddingBottom = '';
  if (typeof root.style.setProperty === 'function') {
    if (px) root.style.setProperty('--notes-top-pad', px + 'px');
    else root.style.removeProperty('--notes-top-pad');
  }
  if (st) st.padApplied = px;
  if (px !== prev && typeof window.scrollBy === 'function' && window.scrollY > 0) window.scrollBy(0, px - prev);
}

/** Close the panel and give the conversation its space back. */
function closeNotesPanel() {
  if (notesPanelKeyHandler) { document.removeEventListener('keydown', notesPanelKeyHandler); notesPanelKeyHandler = null; }
  if (notesPanelResizeHandler) {
    window.removeEventListener('resize', notesPanelResizeHandler);
    if (window.visualViewport && typeof window.visualViewport.removeEventListener === 'function') window.visualViewport.removeEventListener('resize', notesPanelResizeHandler);
    notesPanelResizeHandler = null;
  }
  stepRecorderCancel('notes-search');
  if (notesPanelEl && typeof notesPanelEl.remove === 'function') notesPanelEl.remove();
  const wasOpen = !!notesPanelEl;
  notesPanelEl = null;
  if (!wasOpen) return;
  document.body.classList.remove('notes-dock-wide', 'notes-dock-phone');
  notesDockPad(notesSheetState, viewRoot(), 0);
}

/** Open the docked panel on `tab` ('notes' | 'ask'). */
function openNotesSheet(conv, tab) {
  if (!notesFeatureOn(conv)) return;
  if (notesPanelEl) closeNotesPanel();
  notesPanelEl = h('section', {
    class: 'notes-dock', role: 'complementary', 'aria-label': 'Notes and questions',
  });
  notesSheetState = {
    sheet: notesPanelEl, conv, convId: conv.conversation_id,
    tab: tab === 'ask' ? 'ask' : 'notes', expanded: false, vh: notesReadDockVh(),
    notes: null, nstate: conv.notes.state || 'never', updatedAt: conv.notes.updated_at || null, auto: true,
    asks: null, editor: null, viewer: null, refreshAsked: false, search: null,
    addLocked: false, addText: '', askText: '', askSource: 'typed', askBusy: false, askError: '', addBusy: false, addError: '', statusBusy: false,
    askPolls: {}, askGaveUp: {}, fetchSeq: { notes: 0, asks: 0 }, sig: '',
    bodyEl: null, footEl: null, addInput: null, askInput: null,
  };
  document.body.append(notesPanelEl);
  // Escape closes the panel, unless a sheet or a recording owns the key.
  notesPanelKeyHandler = (ev) => {
    if (ev.key !== 'Escape' || !notesPanelEl || sheetEl || state.capture) return;
    ev.preventDefault();
    if (notesSheetState && notesSheetState.viewer) { notesViewerBack(); return; }
    // Escape anywhere in the search row (field, close) clears its text first; the next Escape collapses the search row; then it closes the panel.
    const sr = notesSheetState && notesSheetState.search;
    const inRow = sr && sr.open && sr.bar && (ev.target === sr.input || (typeof sr.bar.contains === 'function' && sr.bar.contains(ev.target)));
    if (inRow) {
      if (stepRecActive.has('notes-search')) { stepRecorderCancel('notes-search'); return; } // Escape stops a live take first
      if (sr.q) { sr.input.value = ''; notesSearchSet(notesSheetState, ''); } else notesSearchOpenSet(notesSheetState, false);
      return;
    }
    closeNotesPanel();
  };
  document.addEventListener('keydown', notesPanelKeyHandler);
  let dockWide = notesIsWide();
  notesPanelResizeHandler = () => {
    // Crossing 900px swaps the layout shape (grip + expand are phone-only).
    if (notesIsWide() !== dockWide) { dockWide = notesIsWide(); renderNotesSheet(); }
    notesDockLayout();
  };
  window.addEventListener('resize', notesPanelResizeHandler);
  // Some WebViews report the keyboard only through the visual viewport.
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') window.visualViewport.addEventListener('resize', notesPanelResizeHandler);
  notesDockLayout();
  renderNotesSheet();
  refreshNotesSheet();
}

/** The phone's drag handle (the panel's bottom edge): dragging down grows the panel, up shrinks it; resizes between 22vh and 80vh and
 *  remembers the height; arrow keys do the same for keyboard users. */
function notesGrip(st) {
  const grip = h('div', {
    class: 'notes-grip', role: 'separator', 'aria-orientation': 'horizontal',
    'aria-label': 'Resize notes panel', tabindex: '0',
  }, h('span', { class: 'notes-grip-bar' }));
  let startY = 0;
  let startVh = 0;
  let dragging = false;
  grip.addEventListener('pointerdown', (ev) => {
    dragging = true;
    startY = ev.clientY;
    startVh = st.expanded ? NOTES_DOCK_VH_MAX : st.vh;
    if (typeof grip.setPointerCapture === 'function') { try { grip.setPointerCapture(ev.pointerId); } catch { /* synthetic event */ } }
    ev.preventDefault();
  });
  grip.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    st.expanded = false;
    st.vh = notesClampVh(startVh + ((ev.clientY - startY) / notesRefHeight(st)) * 100);
    notesDockLayout();
  });
  const end = () => { if (!dragging) return; dragging = false; notesSaveDockVh(st.vh); };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
    ev.preventDefault();
    const cur = st.expanded ? NOTES_DOCK_VH_MAX : st.vh;
    st.expanded = false;
    st.vh = notesClampVh(cur + (ev.key === 'ArrowDown' ? 6 : -6));
    notesSaveDockVh(st.vh);
    notesDockLayout();
  });
  return grip;
}

/** The panel's fixed parts: one-row header, scrolling body, composer foot,
 *  (phone) drag handle on the bottom edge. */
function notesSheetChildren(st) {
  const tabBtn = (key, label) => h('button', {
    class: 'notes-tab' + (st.tab === key ? ' active' : ''), type: 'button',
    role: 'tab', 'aria-selected': st.tab === key ? 'true' : 'false',
    onclick: () => {
      if (st.tab === key && !st.editor && !st.viewer) return;
      if (typeof notesRememberListScroll === 'function') notesRememberListScroll(st); // the Notes list offset, before Ask replaces it
      st.tab = key;
      st.editor = null;
      st.viewer = null;
      notesSearchOpenSet(st, false, { paint: false });
      renderNotesSheet();
      if (key === 'notes' && typeof notesRestoreListScrollAfter === 'function') notesRestoreListScrollAfter(st, null);
    },
  }, label);
  st.bodyEl = h('div', { class: 'notes-body' });
  // The operator's own touch / wheel marks the list offset as theirs: a pending restore then stands down.
  if (typeof st.bodyEl.addEventListener === 'function') {
    for (const evName of ['touchstart', 'wheel', 'pointerdown']) st.bodyEl.addEventListener(evName, () => { st.touchedAt = Date.now(); }, { passive: true });
  }
  // The search stays out of the way until asked for: a magnifier in the header (Notes tab only) opens one compact row.
  st.searchBtn = st.tab === 'notes' ? h('button', {
    class: 'linkish icon-btn notes-search-toggle', type: 'button',
    'aria-label': 'Search notes', title: 'Search notes', 'aria-expanded': st.search && st.search.open ? 'true' : 'false',
    // With the note editor open there is no list to search: the tap does nothing (no hidden open state, no editor repaint).
    onclick: () => { if (st.editor) return; notesSearchOpenSet(st, !(st.search && st.search.open)); },
  }, searchIcon(18, 'currentColor')) : null;
  st.footEl = h('div', { class: 'notes-foot' });
  const wide = notesIsWide();
  return [
    h('div', { class: 'notes-head' },
      h('div', { class: 'notes-tabs', role: 'tablist' }, tabBtn('notes', 'Notes'), tabBtn('ask', 'Ask')),
      st.searchBtn,
      wide ? null : h('button', {
        class: 'linkish icon-btn', type: 'button',
        'aria-label': st.expanded ? 'Collapse' : 'Expand', title: st.expanded ? 'Collapse' : 'Expand',
        onclick: () => {
          st.expanded = !st.expanded;
          if (!st.expanded) st.vh = notesReadDockVh();
          renderNotesSheet();
          notesDockLayout();
        },
      }, expandIcon(18, 'currentColor')),
      h('button', {
        class: 'linkish icon-btn', type: 'button',
        'aria-label': 'Close', title: 'Close',
        onclick: () => closeNotesPanel(),
      }, '✕')),
    st.bodyEl,
    st.footEl,
    wide ? null : notesGrip(st),
  ];
}

/** Rebuild the whole panel (open, tab switch, expand). Polls repaint only the body. */
function renderNotesSheet() {
  if (!notesSheetOpen()) return;
  const st = notesSheetState;
  notesPanelEl.className = 'notes-dock' + (st.expanded ? ' expanded' : '');
  notesPanelEl.replaceChildren(...notesPaintable(notesSheetChildren(st)));
  paintNotesBody();
  paintNotesFoot();
}

/** `replaceChildren` stringifies null/undefined/false into a text node
 *  ("null" showed under Save), so every paint filters its node list first. */
function notesPaintable(nodes) {
  return nodes.filter((n) => n !== null && n !== undefined && n !== false);
}

function paintNotesBody() {
  if (!notesSheetOpen()) return;
  const st = notesSheetState;
  if (!st.bodyEl) return;
  const nodes = st.editor ? notesEditorView(st)
    : (st.viewer ? notesViewerView(st) : (st.tab === 'ask' ? notesAskView(st) : notesListView(st)));
  const paint = notesPaintable(nodes);
  // The search bar stays attached across repaints (typing, polls): only what follows it is replaced, so the field
  // keeps its focus, caret and any in-progress keyboard composition.
  const bar = st.search && st.search.bar;
  if (bar && paint[0] === bar && bar.parentNode === st.bodyEl) {
    while (st.bodyEl.firstChild !== bar) st.bodyEl.firstChild.remove();
    while (bar.nextSibling) bar.nextSibling.remove();
    st.bodyEl.append(...paint.slice(1));
  } else {
    st.bodyEl.replaceChildren(...paint);
  }
  if (st.editor && st.editor.textEl) st.editor.textEl.focus();
}

function paintNotesFoot() {
  if (!notesSheetOpen()) return;
  const st = notesSheetState;
  if (!st.footEl) return;
  // While the Notes search row is open the Add-a-note composer is not painted (it frees the space; the foot is :empty -> display none).
  const searching = st.tab === 'notes' && st.search && st.search.open;
  st.footEl.replaceChildren(...notesPaintable(st.editor || st.viewer || searching ? [] : (st.tab === 'ask' ? notesAskFoot(st) : notesAddFoot(st))));
}

/** An empty-state block: a muted glyph, one line, one smaller line. */
function notesEmpty(glyph, title, sub) {
  return h('div', { class: 'notes-empty' },
    h('span', { class: 'notes-empty-icon' }, glyph),
    h('p', { class: 'notes-empty-title' }, title),
    h('p', { class: 'notes-empty-sub' }, sub));
}

/** The meta row of a note: pinned, locked, marker (middle-dot separated).
 *  Small inline glyphs lead the pinned and locked words. */
function notesMetaMain(note) {
  return h('div', { class: 'notes-meta-main' },
    note.pinned ? h('span', { class: 'notes-pinned' }, notesGlyph('pin', 12), 'Pinned') : null,
    note.locked ? h('span', { class: 'notes-locked', title: 'Locked: the assistant never changes this note' },
      notesLockIcon(12, 'currentColor'), 'Locked') : null,
    h('span', {}, note.marker));
}

/** A note's text as render blocks: ``` fences, then blank-line paragraphs.
 *  A column-0 line that follows bullet or numbered lines and is not one
 *  itself starts a new block, so a closing sentence never folds into the last
 *  item (indented lines stay with their item). Only ``` is a fence here: a
 *  note never reaches the raw-html, draft or image extractors. */
const NOTE_ITEM_LINE_RE = /^(?:-|\d{1,3}[.)])\s/;
function noteBlocks(text) {
  const blocks = [];
  let buf = [];
  let code = null;
  const flush = () => {
    for (const para of paragraphs(buf.join('\n'))) {
      let part = [];
      let inList = false;
      for (const line of para.split('\n')) {
        const item = NOTE_ITEM_LINE_RE.test(line);
        if (inList && !item && /^\S/.test(line)) {
          blocks.push({ kind: 'text', text: part.join('\n') });
          part = [];
          inList = false;
        }
        if (item) inList = true;
        part.push(line);
      }
      blocks.push({ kind: 'text', text: part.join('\n') });
    }
    buf = [];
  };
  for (const line of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    if (code) {
      if (/^```\s*$/.test(line)) { blocks.push({ kind: 'code', code: code.join('\n') }); code = null; }
      else code.push(line);
    } else if (/^```[\w+#.-]*\s*$/.test(line)) { flush(); code = []; }
    else buf.push(line);
  }
  if (code) blocks.push({ kind: 'code', code: code.join('\n') });
  flush();
  return blocks;
}

/** classifyBlock for a note: a list comes only from lines that start with an
 *  item mark. The classifier's mid-sentence marks would turn "date: 12.
 *  Budget: 40." into a list and drop both numbers from view. */
function noteShape(text) {
  const shape = classifyBlock(text);
  if (shape.kind !== 'list') return shape;
  const first = text.split('\n').find((l) => /^(?:\d{1,3}[.)]|\s*-)\s/.test(l));
  const list = (first && /^\d/.test(first) && answerLineDigitSplit(text)) || answerLineDashSplit(text);
  return list ? { kind: 'list', ...list } : { kind: 'prose' };
}

/** A note's DOM nodes, drawn by the answer components. Notes hold
 *  operator-typed text, so only heading, list, label-value, table, code and
 *  prose can render; anything else stays text. The components get
 *  ANSWER_MAX_DEPTH so they never re-enter the answer pipeline: nested text
 *  (a label's body, a heading's or table's rest) comes back through here. */
function renderNoteBody(text, depth = 0) {
  const nodes = [];
  for (const block of noteBlocks(text)) {
    if (block.kind === 'code') { ANSWER_COMPONENTS.code(block, nodes); continue; }
    const shape = noteShape(block.text);
    const nestedKey = { 'label-value': 'body', heading: 'rest', table: 'rest' }[shape.kind];
    const nested = depth < ANSWER_MAX_DEPTH && nestedKey ? shape[nestedKey] : '';
    (ANSWER_COMPONENTS[shape.kind] || ANSWER_COMPONENTS.prose)(
      nested ? { ...shape, [nestedKey]: '' } : shape, block.text, nodes, ANSWER_MAX_DEPTH);
    // A numbered list shows the numbers the note wrote, not 1, 2, 3.
    if (shape.kind === 'list' && shape.ordered) {
      const numbers = block.text.match(/^\d{1,3}(?=[.)][^\S\n])/gm);
      Array.from(nodes[nodes.length - 1].children).forEach((li, i) => li.setAttribute('value', numbers[i]));
    }
    if (nested) nodes.push(...renderNoteBody(nested, depth + 1));
  }
  return nodes;
}

/** Notes search (2026-12-02). Terms: whitespace-split, lower-cased; a note matches when EVERY term is in its text (AND, case-insensitive). */
function notesSearchTerms(q) {
  return String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
}

function notesSearchMatches(text, terms) {
  const t = String(text || '').toLowerCase();
  return terms.every((w) => t.includes(w));
}

/** The search state lives on the sheet state: it dies with the panel, so a new conversation starts clean. */
function notesSearchState(st) {
  if (!st.search) st.search = { open: false, q: '', input: null, bar: null };
  return st.search;
}

/** What a spoken query becomes: speech-to-text edge punctuation (. , ? ! ; :) and extra whitespace removed. */
function notesSearchVoiceText(raw) {
  return String(raw || '').replace(/^[\s.,?!;:]+|[\s.,?!;:]+$/g, '').replace(/\s+/g, ' ');
}

/** The compact search row (field, mic when recording is available, close): ONE node per open, never rebuilt while open. Rebuilding it moved the
 *  focused field into a detached wrapper, which blurred it after the first letter (and broke keyboard composition);
 *  paintNotesBody keeps it attached. Closing drops it, so the next open starts clean. */
function notesSearchBar(st) {
  const sr = notesSearchState(st);
  if (!sr.bar) {
    sr.input = h('input', {
      class: 'field notes-search-input', type: 'search', placeholder: 'Search notes',
      'aria-label': 'Search notes', autocomplete: 'off', enterkeyhint: 'search',
    });
    sr.input.value = sr.q;
    sr.input.addEventListener('input', () => notesSearchSet(st, sr.input.value));
    // Voice search: the app's recorder, built ONCE with the bar. Its status line is never shown (the row stays one row);
    // a notice (mic unavailable, could not transcribe) rides the field's placeholder instead.
    const rec = typeof stepRecorderControls === 'function'
      ? stepRecorderControls('notes-search', 'Search by voice', (text) => {
        if (rec) rec.status.textContent = '';
        const q = notesSearchVoiceText(text);
        // Dropped silently when the row was closed (or rebuilt) while the take was being transcribed.
        if (!q || notesSheetState !== st || !sr.open || sr.bar !== bar || !sr.input) return;
        sr.input.value = q;
        notesSearchSet(st, q);
        sr.input.focus();
      }, () => {
        if (rec && sr.input && sr.bar === bar) sr.input.placeholder = rec.status.textContent || 'Search notes';
      })
      : null;
    // A tap on the mic clears an earlier notice from the placeholder (a failed attempt sets it again).
    if (rec) rec.btn.addEventListener('click', () => { if (sr.input) sr.input.placeholder = 'Search notes'; });
    const bar = h('div', { class: 'notes-search' }, sr.input, rec ? rec.btn : null,
      h('button', {
        class: 'linkish icon-btn', type: 'button', 'aria-label': 'Close search', title: 'Close search',
        onclick: () => notesSearchOpenSet(st, false),
      }, '✕'));
    sr.bar = bar;
  }
  return sr.bar;
}

/** Open or collapse the search row. Collapsing clears the query (the full list returns); opening focuses the field. */
function notesSearchOpenSet(st, on, opts) {
  const sr = notesSearchState(st);
  const paint = !(opts && opts.paint === false);
  if (!on && !sr.open) return;
  if (on && sr.open) { if (sr.input) sr.input.focus(); return; }
  if (!on) stepRecorderCancel('notes-search'); // no orphaned take behind a closed row
  sr.open = !!on;
  if (on) {
    if (st.viewer && !st.editor) st.viewer = null;
  } else {
    sr.q = '';
    sr.input = null; sr.bar = null;
  }
  if (st.searchBtn) st.searchBtn.setAttribute('aria-expanded', sr.open ? 'true' : 'false');
  if (!paint) return;
  paintNotesBody();
  paintNotesFoot();
  // The focused field leaves with the row: open focuses it, close hands focus back to the magnifier that opened it.
  if (on && sr.input) sr.input.focus();
  else if (!on && st.searchBtn && typeof st.searchBtn.focus === 'function') st.searchBtn.focus();
}

/** A query change: this conversation's notes are filtered on paint (no network). */
function notesSearchSet(st, q) {
  const sr = notesSearchState(st);
  sr.q = String(q || '');
  paintNotesBody();
}

/** Search hits grouped by conversation, each a read-only note card: the archive's "In notes" section; opts: clamp (short cards). */
function notesSearchResults(results, opts) {
  const o = opts || {};
  const groups = [];
  const byId = new Map();
  for (const r of results || []) {
    if (!r || !r.note) continue;
    let g = byId.get(r.conversation_id);
    if (!g) { g = { id: r.conversation_id, title: r.conversation_title, items: [] }; byId.set(r.conversation_id, g); groups.push(g); }
    g.items.push(r);
  }
  const nodes = [];
  for (const g of groups) {
    nodes.push(h('div', { class: 'notes-hit-group' },
      g.title || 'Untitled conversation'));
    for (const r of g.items) {
      const open = () => notesOpenFromSearch(g.id, r.note);
      nodes.push(h('div', { class: 'notes-item notes-hit' + (o.clamp ? ' clamp' : '') + (r.note.pinned ? ' pinned' : '') },
        h('div', {
          class: 'notes-item-main', tabindex: '0', role: 'button',
          onclick: (ev) => { if (ev && ev.target && ev.target.closest && ev.target.closest('a, button')) return; open(); },
          onkeydown: (ev) => { if (ev.key === 'Enter' && ev.target === ev.currentTarget) open(); },
        },
          h('div', { class: 'notes-text' }, h('div', {}, ...renderNoteBody(r.note.text))),
          o.clamp ? null : h('div', { class: 'notes-meta' }, notesMetaMain(r.note)))));
    }
  }
  return nodes;
}

/** Open a found note: in the open panel's own conversation, straight into the viewer; elsewhere, go to that conversation
 *  and let its first render open the panel on the note (notesJumpConsume). */
function notesOpenFromSearch(convId, note) {
  if (notesSheetOpen() && notesSheetState.convId === convId) {
    notesViewerOpen(note);
    return;
  }
  state.notesJump = { convId, note, at: Date.now() };
  navigate('conversation', convId);
}

/** Called after a conversation renders: if a search tap is waiting on THIS conversation, open its Notes panel on that note. */
function notesJumpConsume(conv) {
  const j = state.notesJump;
  if (!j || !conv || j.convId !== conv.conversation_id) return false;
  state.notesJump = null;
  if (Date.now() - j.at > 15000 || !notesFeatureOn(conv)) return false;
  openNotesSheet(conv, 'notes');
  notesViewerOpen(j.note);
  return true;
}

/** The Notes tab body: search, status line, notes, the quiet line. */
function notesListView(st) {
  const nodes = [];
  const sr = st.search || null;
  const query = sr ? sr.q.trim() : '';
  if (sr && sr.open) nodes.push(notesSearchBar(st));
  const status = [h('span', { class: 'notes-status-text', 'aria-live': 'polite' }, notesStatusText(st.nstate, st.updatedAt))];
  if (st.nstate === 'failed') {
    status.push(h('button', {
      class: 'linkish notes-status-link', type: 'button', disabled: st.statusBusy ? true : null,
      onclick: () => notesRequestRefresh(),
    }, 'Try again'));
  }
  nodes.push(h('div', { class: 'notes-status' }, ...status));
  let notes = st.notes || [];
  if (query) {
    const terms = notesSearchTerms(query);
    notes = notes.filter((n) => notesSearchMatches(n.text, terms));
    if (!notes.length) nodes.push(h('p', { class: 'sheet-secondary' }, 'No notes match.'));
  } else if (st.notes && !notes.length) {
    nodes.push(notesEmpty(notesIcon(28, 'currentColor'), 'No notes yet.',
      'Notes appear here as the conversation goes, or add one below.'));
  }
  for (const note of notes) {
    const open = () => notesViewerOpen(note);
    nodes.push(h('div', { class: 'notes-item' + (note.pinned ? ' pinned' : '') + (note.locked ? ' locked' : '') + (note.source_task_id ? ' has-from' : '') },
      h('div', {
        class: 'notes-item-main', tabindex: '0', role: 'button',
        onclick: (ev) => { if (ev && ev.target && ev.target.closest && ev.target.closest('a, button')) return; open(); },
        onkeydown: (ev) => { if (ev.key === 'Enter' && ev.target === ev.currentTarget) open(); },
      },
        h('div', { class: 'notes-text' }, h('div', {}, ...renderNoteBody(note.text))),
        h('div', { class: 'notes-meta' }, notesMetaMain(note))),
      note.source_task_id ? h('button', {
        class: 'linkish notes-from', type: 'button',
        onclick: () => notesScrollToTurn(note.source_task_id),
      }, 'From this turn', notesGlyph('chevron', 12)) : null));
  }
  nodes.push(h('div', { class: 'notes-quiet' }, notesGlyph('info', 14),
    h('span', {}, 'The assistant sees these notes when it works on this conversation.')));
  return nodes;
}

/** The Notes tab's composer: Add a note. */
function notesAddFoot(st) {
  const input = h('textarea', {
    class: 'field notes-add-text', id: 'notes-add-text', rows: '1',
    'aria-label': 'Add a note', placeholder: 'Add a note',
  });
  input.value = st.addText || '';
  input.addEventListener('input', () => { st.addText = input.value; });
  st.addInput = input;
  // One compact row: a pill field (lock and record buttons inside its right edge) and the round send button. The field grows to 4 lines.
  const grow = () => {
    if (!input.style) return;
    input.style.height = 'auto';
    if (input.value) input.style.height = Math.min(Math.max(input.scrollHeight, 44), 110) + 'px';
    else input.style.height = '';
  };
  const save = h('button', {
    class: 'notes-send', type: 'button', disabled: st.addBusy ? true : null,
    'aria-label': 'Save note', title: 'Save note',
    onclick: () => notesAddSave(),
  }, notesGlyph('send', 22));
  const rec = typeof stepRecorderControls === 'function'
    ? stepRecorderControls('notes-add', 'Record a note', (text) => {
      const cur = notesSheetState;
      if (!cur || cur !== st) return;
      st.addText = (st.addText ? st.addText + ' ' : '') + text;
      if (st.addInput) { st.addInput.value = st.addText; grow(); }
    }, () => {})
    : null;
  const lock = h('button', {
    class: 'notes-lock-toggle', type: 'button',
    'aria-label': 'Lock this note', title: 'Locked notes are never changed by the assistant',
    'aria-pressed': st.addLocked ? 'true' : 'false',
    onclick: () => {
      st.addLocked = !st.addLocked;
      lock.setAttribute('aria-pressed', st.addLocked ? 'true' : 'false');
    },
  }, notesLockIcon(16, 'currentColor'));
  input.addEventListener('input', grow);
  // Restored or dictated text sizes the field once it is in the page (scrollHeight is 0 while detached).
  if (input.value) {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(grow);
    else if (typeof queueMicrotask === 'function') queueMicrotask(grow);
  }
  return [
    h('div', { class: 'notes-compose' },
      h('div', { class: 'notes-field has-lock' + (rec ? ' has-rec' : '') }, input, lock, rec ? rec.btn : null, rec ? rec.status : null),
      save),
    st.addError ? h('p', { class: 'sheet-secondary', role: 'alert' }, st.addError) : null,
  ];
}

/** The Ask tab body: the side thread, oldest first. */
function notesAskView(st) {
  if (!st.asks) return [h('p', { class: 'sheet-secondary' }, 'Loading…')];
  if (!st.asks.length) {
    return [notesEmpty(notesGlyph('chat', 28), 'Ask anything about this conversation.',
      'Questions stay here and never become part of the conversation.')];
  }
  const nodes = [];
  for (const ask of st.asks) {
    nodes.push(h('div', { class: 'notes-q' }, ...renderLines(ask.question)));
    const parts = [];
    if (ask.origin === 'busy') {
      parts.push(h('button', {
        class: 'linkish notes-from', type: 'button',
        onclick: () => notesScrollToTurn(ask.task_id),
      }, 'Asked while it was working'));
    }
    if (ask.state === 'answering') {
      parts.push(h('div', { class: 'notes-answer-card notes-typing', 'aria-live': 'polite' },
        h('span', { class: 'notes-dots', 'aria-hidden': 'true' },
          h('span', { class: 'notes-dot' }), h('span', { class: 'notes-dot' }), h('span', { class: 'notes-dot' })),
        h('span', { class: 'notes-typing-text' }, 'Looking…')));
    } else if (ask.state === 'failed') {
      parts.push(h('div', { class: 'notes-answer-card' }, h('p', { class: 'notes-answer-error' }, ask.error || 'Couldn’t answer that.')));
      parts.push(h('div', { class: 'notes-chips' }, h('button', {
        class: 'notes-chip', type: 'button',
        onclick: () => notesRetryAsk(ask.id),
      }, 'Try again')));
    } else {
      parts.push(h('div', { class: 'notes-answer-card' }, h('div', { class: 'notes-answer-text' }, ...renderLines(ask.answer || ''))));
      if (!ask.ack) {
        parts.push(h('div', { class: 'notes-chips' },
          h('button', {
            class: 'notes-chip', type: 'button',
            onclick: () => openNoteEditor(st.conv, { text: ask.answer || '', from: 'ask', askId: ask.id }),
          }, bookmarkIcon(14, 'currentColor'), h('span', {}, 'Save to notes')),
          copyAnswerButton(ask.answer || '', 'Copy this answer', true)));
      }
    }
    nodes.push(h('div', { class: 'notes-a' }, ...parts));
  }
  return nodes;
}

/** The Ask tab's composer. */
function notesAskFoot(st) {
  const input = h('input', {
    class: 'field notes-ask-input', id: 'notes-ask-input', type: 'text',
    'aria-label': 'Ask about this conversation', placeholder: 'Ask about this conversation',
  });
  input.value = st.askText || '';
  input.addEventListener('input', () => { st.askText = input.value; });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); sendNotesAsk(st.askText, st.askSource); }
  });
  st.askInput = input;
  const send = h('button', {
    class: 'notes-send', type: 'button', disabled: st.askBusy ? true : null,
    'aria-label': 'Ask', title: 'Ask',
    onclick: () => sendNotesAsk(st.askText, st.askSource),
  }, notesGlyph('send', 22));
  const rec = typeof stepRecorderControls === 'function'
    ? stepRecorderControls('notes-ask', 'Record a question', (text) => {
      const cur = notesSheetState;
      if (!cur || cur !== st) return;
      st.askText = (st.askText ? st.askText + ' ' : '') + text;
      st.askSource = 'spoken';
      if (st.askInput) st.askInput.value = st.askText;
    }, () => {})
    : null;
  return [
    h('div', { class: 'notes-compose' },
      h('div', { class: 'notes-field' + (rec ? ' has-rec' : '') }, input, rec ? rec.btn : null, rec ? rec.status : null),
      send),
    st.askError ? h('p', { class: 'sheet-secondary', role: 'alert' }, st.askError) : null,
  ];
}

/** An icon-only toolbar button of the read and edit views: 40px hit area,
 *  accessible name and tooltip from `label`, aria-pressed for toggles. */
function notesToolButton(label, glyph, onclick, opts) {
  const o = opts || {};
  const attrs = {
    class: 'notes-tool' + (o.cls ? ' ' + o.cls : ''), type: 'button',
    'aria-label': label, title: o.title || label,
    disabled: o.disabled ? true : null, onclick,
  };
  if (o.pressed !== undefined) attrs['aria-pressed'] = o.pressed ? 'true' : 'false';
  return h('button', attrs, glyph);
}

/** The read view of one note: a header strip (back left; pin, lock, delete
 *  and the primary pencil right), the full text on a card, then its meta
 *  row. Nothing here is editable. */
function notesViewerView(st) {
  const v = st.viewer;
  const note = v.note;
  const busy = !!v.busy;
  const nodes = [
    h('div', { class: 'notes-viewer-bar' },
      h('button', { class: 'linkish notes-back', type: 'button', onclick: () => notesViewerBack() }, '‹ Notes'),
      h('div', { class: 'notes-tools' },
        notesToolButton(note.pinned ? 'Unpin' : 'Pin', notesGlyph('pin', 20),
          () => notesViewerPatch({ pinned: !note.pinned }), { disabled: busy, pressed: note.pinned }),
        notesToolButton(note.locked ? 'Unlock' : 'Lock', notesLockIcon(20, 'currentColor'),
          () => notesViewerPatch({ locked: !note.locked }),
          { disabled: busy, pressed: note.locked, title: 'Locked notes are never changed by the assistant' }),
        notesToolButton('Quote in a new message', notesGlyph('quote', 20), () => notesViewerQuote(), { disabled: busy }),
        notesToolButton('Delete', notesGlyph('trash', 20), () => notesViewerDelete(), { disabled: busy, cls: 'notes-tool-danger' }),
        h('button', {
          class: 'notes-tool notes-pencil', type: 'button',
          'aria-label': 'Edit note', title: 'Edit note',
          onclick: () => openNoteEditor(st.conv, { note }),
        }, notesPencilIcon(20, 'currentColor')))),
    h('div', { class: 'notes-viewer-card' },
      h('div', { class: 'notes-viewer-text' }, h('div', {}, ...renderNoteBody(note.text))),
      h('div', { class: 'notes-meta notes-viewer-meta' },
        notesMetaMain(note),
        note.source_task_id ? h('button', {
          class: 'linkish notes-from notes-viewer-from', type: 'button',
          onclick: () => notesScrollToTurn(note.source_task_id),
        }, 'From this turn', notesGlyph('chevron', 12)) : null)),
  ];
  if (v.error) nodes.push(h('p', { class: 'sheet-secondary', role: 'alert' }, v.error));
  return nodes;
}

/** "Quote in a new message": close the panel and open a reply composer on this
 *  conversation with the note staged as a quote pill (field focused). */
function notesViewerQuote() {
  const st = notesSheetState;
  const v = notesSheetOpen() && st.viewer;
  if (!v) return;
  const note = v.note;
  const live = state.conversation && state.conversation.conversation_id === st.convId ? state.conversation : st.conv;
  closeNotesPanel();
  openComposer({ continuesTaskId: live.latest_task_id, steer: replySteerMode(live), conv: live, quotes: [note] });
}

/** Where the notes list was scrolled when a note (or the editor) took over the panel. */
function notesRememberListScroll(st) {
  if (!st || !st.bodyEl || st.viewer || st.editor || st.tab !== 'notes') return;
  if (typeof st.bodyEl.scrollTop === 'number') st.listY = st.bodyEl.scrollTop;
}

/** Back on the notes list: put the remembered offset back. Returns the time of the restore;
 *  pass it as "since" to the second call (after the refresh repaint) so a touch in between wins. */
function notesRestoreListScroll(st, since) {
  if (!st || typeof st.listY !== 'number' || !st.bodyEl || st.viewer || st.editor || st.tab !== 'notes') return Date.now();
  if (since && st.touchedAt > since) return since;
  st.bodyEl.scrollTop = st.listY;
  return Date.now();
}

/** Restore now, and again once the refresh that follows a return to the list has repainted. */
function notesRestoreListScrollAfter(st, refreshing) {
  const since = notesRestoreListScroll(st);
  return Promise.resolve(refreshing).then(() => { notesRestoreListScroll(st, since); });
}

/** Open the read view for a note (a list card tap). */
function notesViewerOpen(note) {
  const st = notesSheetState;
  if (!notesSheetOpen()) return;
  if (typeof notesRememberListScroll === 'function') notesRememberListScroll(st);
  st.editor = null;
  st.viewer = { note, busy: false, error: '' };
  paintNotesBody();
  paintNotesFoot();
  if (st.bodyEl) st.bodyEl.scrollTop = 0;
}

/** Back from the read view to the list. */
function notesViewerBack() {
  const st = notesSheetState;
  if (!notesSheetOpen()) return;
  st.viewer = null;
  paintNotesBody();
  paintNotesFoot();
  const refreshed = refreshNotesSheet(true);
  if (typeof notesRestoreListScrollAfter === 'function') notesRestoreListScrollAfter(st, refreshed);
}

/** Pin / Lock from the read view: PATCH with the version, repaint with the new note. */
async function notesViewerPatch(patch) {
  const st = notesSheetState;
  const v = notesSheetOpen() && st.viewer;
  if (!v || v.busy) return;
  v.busy = true;
  v.error = '';
  paintNotesBody();
  let resp = null;
  try {
    resp = await api(notesApiPath(st.convId, 'notes/' + encodeURIComponent(v.note.id)), {
      method: 'PATCH', body: JSON.stringify(Object.assign({ version: v.note.version }, patch)),
    });
  } catch (e) {
    if (e && e.status === 401) { closeNotesPanel(); return; }
    if (!notesSheetOpen() || notesSheetState !== st || st.viewer !== v) return;
    v.busy = false;
    if (e && e.status === 409 && e.body && e.body.note) v.note = e.body.note;
    v.error = e && e.status === 409 ? 'This note just changed — try again.' : notesErrorText(e, 'Could not save that — try again in a moment.');
    paintNotesBody();
    return;
  }
  if (!notesSheetOpen() || notesSheetState !== st || st.viewer !== v) return;
  v.busy = false;
  if (resp && resp.note) v.note = resp.note;
  paintNotesBody();
  await refreshNotesSheet(true);
  if (typeof refreshConversation === 'function') refreshConversation().catch(() => {});
}

/** Delete from the read view; returns to the list. */
async function notesViewerDelete() {
  const st = notesSheetState;
  const v = notesSheetOpen() && st.viewer;
  if (!v || v.busy) return;
  v.busy = true;
  v.error = '';
  paintNotesBody();
  try {
    await api(notesApiPath(st.convId, 'notes/' + encodeURIComponent(v.note.id)), { method: 'DELETE' });
  } catch (e) {
    if (e && e.status === 401) { closeNotesPanel(); return; }
    if (!notesSheetOpen() || notesSheetState !== st || st.viewer !== v) return;
    v.busy = false;
    v.error = notesErrorText(e, 'Could not delete that — try again in a moment.');
    paintNotesBody();
    return;
  }
  if (!notesSheetOpen() || notesSheetState !== st) return;
  st.viewer = null;
  paintNotesBody();
  paintNotesFoot();
  const refreshed = refreshNotesSheet(true);
  if (typeof notesRestoreListScrollAfter === 'function') notesRestoreListScrollAfter(st, refreshed);
  await refreshed;
  if (typeof refreshConversation === 'function') refreshConversation().catch(() => {});
}

/** The editor view: an existing note (Save, Pin/Unpin, Delete) or a new one. */
function notesEditorView(st) {
  const ed = st.editor;
  const textEl = h('textarea', { class: 'field notes-editor-text', id: 'notes-editor-text', 'aria-label': 'Note text' });
  textEl.value = ed.text || '';
  textEl.addEventListener('input', () => { ed.text = textEl.value; });
  ed.textEl = textEl;
  const nodes = [textEl];
  if (ed.stale) {
    nodes.push(h('div', { class: 'notes-stale', role: 'alert' },
      h('p', {}, 'This note changed while you were editing.'),
      h('div', { class: 'act-row' },
        h('button', { class: 'act act-quiet', type: 'button', onclick: () => notesEditorKeepMine() }, 'Keep mine as a new note'),
        h('button', { class: 'act act-quiet', type: 'button', onclick: () => notesEditorDiscard() }, 'Discard mine'))));
  }
  nodes.push(h('label', { class: 'notes-lock-row' },
    h('input', {
      type: 'checkbox', checked: ed.locked ? true : null,
      onchange: (ev) => { ed.locked = !!(ev && ev.target && ev.target.checked); },
    }),
    notesLockIcon(16, 'currentColor'),
    h('span', {}, 'Locked — the assistant won’t change this note')));
  if (ed.error) nodes.push(h('p', { class: 'sheet-secondary', role: 'alert' }, ed.error));
  const busy = !!ed.busy;
  const acts = [];
  if (ed.note) {
    acts.push(h('div', { class: 'notes-tools notes-editor-tools' },
      notesToolButton(ed.note.pinned ? 'Unpin' : 'Pin', notesGlyph('pin', 20),
        () => notesEditorPin(), { disabled: busy, pressed: ed.note.pinned }),
      notesToolButton('Delete', notesGlyph('trash', 20), () => notesEditorDelete(), { disabled: busy, cls: 'notes-tool-danger' })));
  }
  acts.push(h('button', { class: 'act act-quiet notes-cancel', type: 'button', onclick: () => notesEditorDiscard() }, 'Cancel'));
  acts.push(h('button', {
    class: 'act act-primary', type: 'button', disabled: busy ? true : null,
    onclick: () => notesEditorSave(),
  }, 'Save'));
  nodes.push(h('div', { class: 'notes-editor-actions' }, ...acts));
  return nodes;
}

/** Open the note editor (existing note via opts.note, or new text); opens the
 *  sheet first when it is not already showing this conversation. */
function openNoteEditor(conv, opts) {
  if (!notesFeatureOn(conv)) return;
  if (!notesSheetOpen() || notesSheetState.convId !== conv.conversation_id) openNotesSheet(conv, 'notes');
  const st = notesSheetState;
  const o = opts || {};
  st.tab = 'notes';
  if (typeof notesRememberListScroll === 'function') notesRememberListScroll(st);
  st.viewer = null;
  st.editor = {
    note: o.note || null,
    locked: o.note ? !!o.note.locked : false,
    text: o.note ? o.note.text : String(o.text || ''),
    from: o.from || 'typed', taskId: o.taskId || null, askId: o.askId || null,
    stale: false, error: '', busy: false, textEl: null,
  };
  renderNotesSheet();
}

function notesEditorSet(patch) {
  const st = notesSheetState;
  if (!notesSheetOpen() || !st.editor) return null;
  Object.assign(st.editor, patch);
  paintNotesBody();
  return st.editor;
}

/** After a write: leave the editor and re-read the list. */
async function notesAfterWrite(showNote) {
  const st = notesSheetState;
  if (!notesSheetOpen()) return;
  st.editor = null;
  st.viewer = showNote ? { note: showNote, busy: false, error: '' } : null;
  renderNotesSheet();
  const refreshed = refreshNotesSheet(true);
  if (typeof notesRestoreListScrollAfter === 'function') notesRestoreListScrollAfter(st, refreshed);
  await refreshed;
  if (typeof refreshConversation === 'function') refreshConversation().catch(() => {});
}

function notesEditorFailed(e) {
  if (e && e.status === 401) { closeNotesPanel(); return; }
  if (e && e.status === 409 && e.serverError === 'stale') {
    notesEditorSet({ busy: false, stale: true, error: '' });
    return;
  }
  notesEditorSet({ busy: false, error: notesErrorText(e, 'Could not save that — try again in a moment.') });
}

async function notesEditorSave() {
  const st = notesSheetState;
  const ed = notesSheetOpen() && st.editor;
  if (!ed || ed.busy) return;
  const text = String(ed.text || '').trim();
  if (!text) return;
  ed.busy = true;
  ed.error = '';
  const note = ed.note;
  let saved = note;
  try {
    if (note) {
      const body = { version: note.version };
      if (text !== note.text) body.text = text;
      if (!!ed.locked !== !!note.locked) body.locked = !!ed.locked;
      if (body.text !== undefined || body.locked !== undefined) {
        const resp = await api(notesApiPath(st.convId, 'notes/' + encodeURIComponent(note.id)), {
          method: 'PATCH', body: JSON.stringify(body),
        });
        if (resp && resp.note) saved = resp.note;
      }
    } else {
      await api(notesApiPath(st.convId, 'notes'), {
        method: 'POST',
        body: JSON.stringify({
          text, from: ed.from, task_id: ed.taskId || undefined, ask_id: ed.askId || undefined,
          locked: ed.locked ? true : undefined,
        }),
      });
    }
  } catch (e) { notesEditorFailed(e); return; }
  await notesAfterWrite(note ? saved : null);
}

async function notesEditorPin() {
  const st = notesSheetState;
  const ed = notesSheetOpen() && st.editor;
  if (!ed || !ed.note || ed.busy) return;
  ed.busy = true;
  try {
    await api(notesApiPath(st.convId, 'notes/' + encodeURIComponent(ed.note.id)), {
      method: 'PATCH', body: JSON.stringify({ version: ed.note.version, pinned: !ed.note.pinned }),
    });
  } catch (e) { notesEditorFailed(e); return; }
  await notesAfterWrite();
}

async function notesEditorDelete() {
  const st = notesSheetState;
  const ed = notesSheetOpen() && st.editor;
  if (!ed || !ed.note || ed.busy) return;
  ed.busy = true;
  try {
    await api(notesApiPath(st.convId, 'notes/' + encodeURIComponent(ed.note.id)), { method: 'DELETE' });
  } catch (e) { notesEditorFailed(e); return; }
  await notesAfterWrite();
}

/** Stale save: keep the operator's own text as a new typed note. */
async function notesEditorKeepMine() {
  const st = notesSheetState;
  const ed = notesSheetOpen() && st.editor;
  if (!ed || ed.busy) return;
  const text = String(ed.text || '').trim();
  if (!text) return;
  ed.busy = true;
  try {
    await api(notesApiPath(st.convId, 'notes'), {
      method: 'POST', body: JSON.stringify(ed.locked ? { text, from: 'typed', locked: true } : { text, from: 'typed' }),
    });
  } catch (e) { notesEditorFailed(e); return; }
  await notesAfterWrite();
}

/** Leave the editor without saving. */
function notesEditorDiscard() {
  const st = notesSheetState;
  if (!notesSheetOpen()) return;
  const back = st.editor && st.editor.note;
  st.editor = null;
  st.viewer = back ? { note: back, busy: false, error: '' } : null;
  renderNotesSheet();
  const refreshed = refreshNotesSheet(true);
  if (typeof notesRestoreListScrollAfter === 'function') notesRestoreListScrollAfter(st, refreshed);
}

/** The Add a note row's Save. */
async function notesAddSave() {
  const st = notesSheetState;
  if (!notesSheetOpen() || st.addBusy) return;
  const text = String(st.addText || '').trim();
  if (!text) return;
  st.addBusy = true;
  st.addError = '';
  paintNotesFoot();
  try {
    await api(notesApiPath(st.convId, 'notes'), {
      method: 'POST', body: JSON.stringify(st.addLocked ? { text, from: 'typed', locked: true } : { text, from: 'typed' }),
    });
    st.addText = '';
    st.addLocked = false;
  } catch (e) {
    if (e && e.status === 401) { closeNotesPanel(); return; }
    st.addError = notesErrorText(e, 'Could not save that — try again in a moment.');
  }
  st.addBusy = false;
  if (notesSheetOpen() && notesSheetState === st) {
    paintNotesFoot();
    await refreshNotesSheet(true);
    if (typeof refreshConversation === 'function') refreshConversation().catch(() => {});
  }
}

/** Ask the server to refresh the automatic notes now. */
async function notesRequestRefresh() {
  const st = notesSheetState;
  if (!notesSheetOpen() || st.statusBusy) return;
  st.statusBusy = true;
  try {
    await api(notesApiPath(st.convId, 'notes/refresh'), { method: 'POST' });
    st.nstate = 'updating';
  } catch (e) {
    if (e && e.status === 401) { closeNotesPanel(); return; }
    if (e && e.status === 409) { st.auto = false; st.nstate = 'off'; }
  }
  st.statusBusy = false;
  if (!st.editor && !st.viewer) paintNotesBody();
}

/** Re-read the notes and the side thread. Called when the sheet opens, after
 *  writes, and by every poll tick (a no-op while closed). A note open in the
 *  editor is never re-rendered. */
async function refreshNotesSheet(force) {
  try { await notesRefreshCore(force); } catch { /* a repaint failure must never break the poll tick */ }
}

async function notesRefreshCore(force) {
  if (!notesSheetOpen()) return;
  const st = notesSheetState;
  const seqN = ++st.fetchSeq.notes;
  const seqA = ++st.fetchSeq.asks;
  const [nr, ar] = await Promise.all([
    api(notesApiPath(st.convId, 'notes')).catch((e) => e),
    api(notesApiPath(st.convId, 'asks')).catch((e) => e),
  ]);
  if (!notesSheetOpen() || notesSheetState !== st) return;
  if ((nr instanceof ApiError && nr.status === 401) || (ar instanceof ApiError && ar.status === 401)) return;
  if (!(nr instanceof Error) && nr && Array.isArray(nr.notes) && seqN === st.fetchSeq.notes) {
    st.notes = nr.notes;
    st.nstate = nr.state || st.nstate;
    st.updatedAt = nr.updated_at || null;
    st.auto = nr.auto !== false;
  }
  let pending = false;
  if (!(ar instanceof Error) && ar && Array.isArray(ar.asks) && seqA === st.fetchSeq.asks) {
    st.asks = ar.asks;
    pending = ar.asks.some((a) => a.state === 'answering');
  }
  const sig = JSON.stringify([st.notes, st.nstate, st.updatedAt, st.asks]);
  const changed = sig !== st.sig;
  st.sig = sig;
  if (st.viewer && st.notes && !st.viewer.busy) {
    const fresh = st.notes.find((n) => n.id === st.viewer.note.id);
    if (!fresh) { st.viewer = null; paintNotesFoot(); } // the note is gone: bring the composer back
    else if (fresh.version !== st.viewer.note.version) st.viewer.note = fresh;
  }
  if (!st.editor && (changed || force)) {
    const el = st.bodyEl;
    const stick = !!(el && st.tab === 'ask' && el.scrollHeight - el.scrollTop - el.clientHeight < 80);
    paintNotesBody();
    if (stick && el) el.scrollTop = el.scrollHeight;
  }
  if (pending) for (const a of st.asks) if (a.state === 'answering' && !st.askGaveUp[a.id]) pollNotesAsk(a.id);
  // First look at a conversation whose notes were never filled in: ask once.
  if (!st.refreshAsked && st.auto && st.nstate === 'never' && st.notes) {
    st.refreshAsked = true;
    notesRequestRefresh();
  }
}

/** Send one question to the side thread; the answer is polled in. */
async function sendNotesAsk(text, source) {
  const st = notesSheetState;
  if (!notesSheetOpen() || st.askBusy) return;
  const question = String(text || '').trim();
  if (!question) return;
  st.askBusy = true;
  st.askError = '';
  paintNotesFoot();
  let ask = null;
  try {
    const resp = await api(notesApiPath(st.convId, 'asks'), {
      method: 'POST',
      body: JSON.stringify({
        question, source: source === 'spoken' ? 'spoken' : 'typed', client_request_id: notesRequestId(),
      }),
    });
    ask = resp && resp.ask;
    st.askText = '';
    st.askSource = 'typed';
  } catch (e) {
    if (e && e.status === 401) { closeNotesPanel(); return; }
    st.askError = notesErrorText(e, 'Could not send that — try again in a moment.');
  }
  st.askBusy = false;
  if (!notesSheetOpen() || notesSheetState !== st) return;
  if (ask) {
    st.asks = (st.asks || []).filter((a) => a.id !== ask.id).concat([ask]);
    if (st.tab === 'ask' && !st.editor) {
      paintNotesBody();
      if (st.bodyEl) st.bodyEl.scrollTop = st.bodyEl.scrollHeight;
    }
    if (ask.state === 'answering') pollNotesAsk(ask.id);
  }
  paintNotesFoot();
}

async function notesRetryAsk(askId) {
  const st = notesSheetState;
  if (!notesSheetOpen()) return;
  try {
    const resp = await api(notesApiPath(st.convId, 'asks/' + encodeURIComponent(askId) + '/retry'), { method: 'POST' });
    if (resp && resp.ask && notesSheetState === st) {
      st.asks = (st.asks || []).map((a) => (a.id === askId ? resp.ask : a));
      if (!st.editor) paintNotesBody();
      pollNotesAsk(askId);
    }
  } catch (e) {
    if (e && e.status === 401) { closeNotesPanel(); return; }
    if (notesSheetOpen() && notesSheetState === st) {
      st.askError = notesErrorText(e, 'Could not try again — wait a moment and retry.');
      paintNotesFoot();
    }
  }
}

/** Poll one answering question every 1.5 s while the sheet is open; stops
 *  once it settles or after 90 s (the next poll tick still refreshes it). */
function pollNotesAsk(askId) {
  const st = notesSheetState;
  if (!notesSheetOpen() || st.askPolls[askId]) return;
  const startedAt = Date.now();
  const tick = async () => {
    delete st.askPolls[askId];
    if (!notesSheetOpen() || notesSheetState !== st) return;
    const row = (st.asks || []).find((a) => a.id === askId);
    if (!row || row.state !== 'answering') return;
    if (Date.now() - startedAt > 90000) { st.askGaveUp[askId] = true; return; }
    try {
      const resp = await api(notesApiPath(st.convId, 'asks/' + encodeURIComponent(askId)));
      if (resp && resp.ask && notesSheetOpen() && notesSheetState === st) {
        st.asks = (st.asks || []).map((a) => (a.id === askId ? resp.ask : a));
        if (!st.editor && resp.ask.state !== 'answering') paintNotesBody();
        if (resp.ask.state !== 'answering') return;
      }
    } catch (e) {
      if (e && e.status === 401) return;
    }
    if (notesSheetOpen() && notesSheetState === st && !st.askPolls[askId]) {
      st.askPolls[askId] = setTimeout(tick, 1500);
    }
  };
  st.askPolls[askId] = setTimeout(tick, 1500);
}

/**
 * The Commands bottom sheet (W4 palette, 2026-09-27) — the conversation
 * actions sheet's idiom. It lists the install's fixed system actions (GET
 * /commands returns {name,label} pairs — plain labels, no ids) and a press
 * POSTs {name, client_id}. The client_id is minted ONCE per press and resent
 * on the sheet's own transient-failure retry, so a retried send can never run
 * the same action twice. Replies are client-rendered from the HTTP status —
 * the server's 200 body stays minimal on purpose.
 */
function openCommandsSheet() {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Commands', tabindex: '-1',
  },
    h('div', { class: 'pill-row' },
      h('span', { class: 'pill' }, 'Commands'),
      h('span', { class: 'sheet-secondary' }, 'system actions')),
    h('div', { class: 'menu-rows', id: 'commands-sheet-body' }));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
  loadCommandsRows(sheetEl);
}

/** The sheet's mutable body; gone once the sheet closes. */
function commandsSheetBody(sheet) {
  return sheet ? sheet.querySelector('#commands-sheet-body') : null;
}

/** Local, always-present first row of the Commands sheet: uploads the
 *  on-device diagnostic log on demand. Not a server command. */
function diagnosticsRow() {
  const label = h('span', {}, 'Send diagnostics to support');
  return h('button', {
    class: 'menu-row', type: 'button',
    onclick: async (ev) => {
      const btn = ev.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      label.textContent = 'Sending…';
      let ok = false;
      try { ok = await clientLogSendNow(); } catch { ok = false; }
      label.textContent = ok ? 'Diagnostics sent' : 'Could not send — try again';
      btn.disabled = false;
    },
  }, commandIcon(18, 'currentColor'), label);
}

async function loadCommandsRows(sheet) {
  const bodyEl = commandsSheetBody(sheet);
  if (!bodyEl) return;
  bodyEl.replaceChildren(h('p', { class: 'sheet-secondary', 'aria-live': 'polite' }, 'Loading…'));
  try {
    const resp = await api('/commands');
    if (commandsSheetBody(sheet) !== bodyEl) return; // closed or re-opened mid-flight
    const commands = resp && Array.isArray(resp.commands) ? resp.commands : [];
    if (!commands.length) throw new ApiError(0, 'empty command list');
    bodyEl.replaceChildren(diagnosticsRow(), ...commands.map((cmd) => h('button', {
      class: 'menu-row', type: 'button',
      onclick: (ev) => sendCommand(ev.currentTarget, cmd, sheet),
    }, commandIcon(18, 'currentColor'), h('span', {}, cmd.label))));
  } catch (e) {
    // Session-expired 401s already routed to login — drop the sheet so it
    // never sits on top of the sign-in form. Anything else means this install
    // predates the endpoint or is unreachable — plain fallback row.
    if (e && e.status === 401) { if (sheetEl === sheet) closeSheet(); return; }
    if (commandsSheetBody(sheet) !== bodyEl) return;
    bodyEl.replaceChildren(diagnosticsRow(), h('p', { class: 'sheet-secondary' }, "Commands aren't available on this install"));
  }
}

/** One command press: mint the idempotency nonce once, POST, and re-send the
 *  SAME {name, client_id} on the sheet's own retry of a transient fetch
 *  failure (a request the server may never have seen). The row is disabled
 *  while the POST is in flight; a failure notice leaves the sheet open so the
 *  operator can press again — the minted id is per press, so a fresh press is
 *  a fresh intent and never dedup-suppressed against the failed one. */
async function sendCommand(row, cmd, sheet) {
  if (row.disabled) return;
  row.disabled = true;
  const name = cmd.name;
  const client_id = crypto.randomUUID();
  const send = () => api('/commands', { method: 'POST', body: JSON.stringify({ name, client_id }) });
  try {
    try {
      await send();
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 0)) throw e;
      await send(); // transient fetch failure: resend the same client_id once
    }
    if (sheetEl === sheet) closeSheet();
    showNotice(cmd.label + ' started — the result follows on its own when it finishes.');
    return;
  } catch (e) {
    row.disabled = false;
    const status = e instanceof ApiError ? e.status : 0;
    if (status === 401) { if (sheetEl === sheet) closeSheet(); return; } // session expired — login is already up
    if (status === 409) showNotice('Already sent — it is still running.');
    else if (status === 429) showNotice('Too many at once — give it a minute and try again.');
    else showNotice('Could not start that — try again in a moment.');
  }
}

/**
 * The share bottom sheet (vi-19787afc4b2e), in the feedback sheet's idiom.
 * With an active link: the `/s/:token` URL, Share (the Web Share API — the
 * native Android/iOS/desktop system share sheet; the action is HIDDEN
 * entirely where the API is unavailable, so Copy link is a real fallback,
 * never a broken button), Copy link with the same check-glyph feedback as
 * copy elsewhere, and a quiet Stop sharing below. With none: it mints one
 * first (preparing state) and re-renders into the active state; a mint
 * failure renders inside the sheet with a retry. conv.share stays in
 * conversationSignature, so a share made from another device still
 * re-renders the conversation underneath.
 */
function openShareSheet() {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  const conv = state.conversation;
  const pillChildren = [h('span', { class: 'pill' }, 'Share')];
  if (conv) pillChildren.push(h('span', { class: 'sheet-secondary' }, 'about ' + sheetTargetQuote(conv)));
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', { class: 'sheet', id: 'share-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Share conversation', tabindex: '-1' },
    h('div', { class: 'pill-row' }, ...pillChildren),
    h('div', { id: 'share-sheet-body' }));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
  const share = conv && conv.share && conv.share.active ? conv.share : null;
  if (share) renderShareSheetActive(share.token);
  else renderShareSheetMinting();
}

/** The sheet's mutable middle; gone once the sheet closes. */
function shareSheetBody() {
  const sheet = document.getElementById('share-sheet');
  return sheet ? sheet.querySelector('#share-sheet-body') : null;
}

async function mintShareLink() {
  const resp = await api('/conversations/' + encodeURIComponent(state.conversationId) + '/share', { method: 'POST' });
  if (state.conversation) state.conversation.share = { active: true, token: resp.token, created_at: resp.created_at };
  return resp.token;
}

function renderShareSheetMinting() {
  const bodyEl = shareSheetBody();
  if (!bodyEl) return;
  bodyEl.replaceChildren(h('p', { class: 'sheet-secondary', 'aria-live': 'polite' }, 'Preparing link…'));
  mintShareLink().then((token) => {
    if (shareSheetBody()) renderShareSheetActive(token);
  }, (e) => {
    renderShareSheetMintError(e && e.message ? e.message : 'unknown error');
  });
}

function renderShareSheetMintError(message) {
  const bodyEl = shareSheetBody();
  if (!bodyEl) return;
  bodyEl.replaceChildren(
    h('p', { class: 'sheet-secondary' }, 'Could not create the link: ' + message),
    h('div', { class: 'act-row share-act-row' },
      h('button', { class: 'act act-quiet', type: 'button', onclick: () => renderShareSheetMinting() }, 'Try again')));
}

/** Share/Stop failures land INSIDE the sheet (vi-19787afc4b2e), never as a
 *  notice behind it — the operator is looking at the sheet. */
function renderShareSheetError(message) {
  const bodyEl = shareSheetBody();
  if (!bodyEl) return;
  let slot = bodyEl.querySelector('#share-sheet-error-slot');
  if (!slot) {
    slot = h('div', { id: 'share-sheet-error-slot' });
    bodyEl.append(slot);
  }
  slot.replaceChildren(h('p', { class: 'sheet-secondary' }, message));
}

function renderShareSheetActive(token) {
  const bodyEl = shareSheetBody();
  if (!bodyEl) return;
  const url = location.origin + '/s/' + token;
  const actions = [];
  if (navigator.share) {
    actions.push(h('button', {
      class: 'act act-primary', type: 'button',
      onclick: async () => {
        try {
          await navigator.share({ title: 'Voice Inbox conversation', url });
        } catch (e) {
          // A dismissal is the operator's own choice, not a failure.
          if (e && e.name === 'AbortError') return;
          renderShareSheetError('Could not share: ' + (e && e.message ? e.message : 'unknown error'));
        }
      },
    }, 'Share'));
  }
  const copy = h('button', {
    class: 'act act-quiet', type: 'button',
    'aria-label': 'Copy link', title: 'Copy link',
  }, 'Copy link');
  copy.addEventListener('click', () => copyAnswerText(url, copy, () => {
    copy.replaceChildren('Copy link');
  }));
  actions.push(copy);
  const stop = h('button', {
    class: 'linkish share-stop', type: 'button',
    'aria-label': 'Stop sharing', title: 'Stop sharing',
  }, 'Stop sharing');
  stop.addEventListener('click', async () => {
    stop.disabled = true;
    try {
      await api('/conversations/' + encodeURIComponent(state.conversationId) + '/unshare', { method: 'POST' });
      if (state.conversation) state.conversation.share = { active: false };
      // The link is gone — staying in a sheet whose whole purpose was that
      // link would only tempt a re-mint; close and confirm by notice.
      closeSheet();
      showNotice('Sharing stopped.');
    } catch (e) {
      stop.disabled = false;
      renderShareSheetError('Could not stop sharing: ' + (e && e.message ? e.message : 'unknown error'));
    }
  });
  bodyEl.replaceChildren(
    h('p', { class: 'share-url', 'aria-live': 'polite' }, url),
    h('div', { class: 'act-row share-act-row' }, ...actions),
    stop);
}

async function refreshConversation() {
  const id = state.conversationId;
  if (!id) return;
  let conv;
  try {
    const resp = await api('/conversations/' + encodeURIComponent(id), { conditional: true });
    conv = resp.conversation;
  } catch (e) {
    if (e.status === 401 || e.status === 0) return;
    const slot = document.getElementById('conv-notice-slot');
    if (slot) slot.replaceChildren(
      notice('Could not load: ' + e.message),
      h('button', {
        class: 'act act-quiet', type: 'button',
        onclick: () => refreshConversation(),
      }, 'Try again'));
    else showNotice('Could not load: ' + e.message);
    return;
  }
  if (state.conversationId !== id) return; // navigated away meanwhile
  clearNotice();
  // Mail rule (2026-11-09): the earlier-turn fold judges "seen" against the
  // viewed_at AS IT WAS WHEN THIS PAGE OPENED, never the live one — the view
  // stamp postConversationViewed posts below advances viewed_at for the next
  // poll, which used to fold a just-answered turn mid-session. Snapshot once
  // per open (showConversation resets it); null = never viewed = all unread.
  if (state.foldOpenViewedAt === undefined) state.foldOpenViewedAt = conv.viewed_at || null;
  conv.fold_viewed_at = state.foldOpenViewedAt;
  // The fold set is frozen at the FIRST render of this open (conversationTurns
  // fills the holder): a turn that was in view at open — or any turn added
  // later — never folds during the live session, only on re-open.
  if (!state.foldOpen) state.foldOpen = { ids: null };
  conv.fold_open = state.foldOpen;
  postConversationViewed(conv);
  closeConversationNotifications(conv);
  state.conversation = conv;
  if (typeof noteHeartbeats === 'function') { noteHeartbeats(conv); paintHeartbeats(); }
  checkSteerOutcomes(conv);
  // OD-1: lazily re-read this conversation's stored recordings (once per id).
  annHydrateConversation(conv).then((n) => { if (n) annRefreshConversation(); }).catch(() => {});
  const sig = conversationSignature(conv);
  if (sig === state.signature) return;
  state.signature = sig;
  const renderT0 = perfNow();
  renderConversationBody(conv);
  perfAfterRender('conv', renderT0, Array.isArray(conv.tasks) ? conv.tasks.length : 0);
  // Open lands on the newest turn (once per open; later poll re-renders never
  // move the operator). scrollIntoView finds the right scroller — window on
  // phone, the split detail pane on desktop.
  if (!state.openScrolled) {
    state.openScrolled = true;
    // A reload brings the operator back to where they were: that one open restores
    // the saved offset INSTEAD of landing on the newest turn.
    if (typeof listPlaceRestoreConversation === 'function' && listPlaceRestoreConversation(id)) {
      syncLiveWatch(conv);
      return;
    }
    const logEl = document.querySelector('#conv-body .log');
    const lastEl = logEl && logEl.lastElementChild;
    if (lastEl && typeof lastEl.scrollIntoView === 'function') {
      // The record footer is position:fixed over the bottom ~66px: align the
      // newest turn's end ABOVE it (same clearance as .view-root.compact-footer's
      // padding), not under it.
      if (lastEl.style) lastEl.style.scrollMarginBottom = 'calc(72px + env(safe-area-inset-bottom, 0px))';
      lastEl.scrollIntoView({ block: 'end' });
    }
  }
  syncLiveWatch(conv);
}

/**
 * Origin banner (t-3, 2026-09-18): when this conversation carries
 * feedback_about (routes.ts's `feedback` field — inherited across every
 * continuation turn since Option 1, never just the root screen), a chip at
 * the top of the conversation view links back to what the feedback is
 * about. `conv.feedback` is undefined (key omitted) when the thread carries
 * no feedback_about — see publicConversationSummary/conversationDetailHandler.
 */
function feedbackOriginBanner(conv) {
  if (!conv.feedback) return null;
  const target = conv.feedback.title ? '“' + conv.feedback.title + '”' : 'an earlier conversation';
  const lead = conv.feedback.level === 'task' ? 'Feedback on a message in ' : 'Feedback on ';
  return h('button', {
    class: 'origin-banner', type: 'button',
    onclick: () => navigate('conversation', conv.feedback.conversationId),
  }, h('span', { class: 'origin-banner-text' }, lead + target), h('span', { class: 'origin-banner-arrow', 'aria-hidden': 'true' }, '›'));
}

/** Fork origin banner (2026-12-07): a fork carries `conv.fork` — the
 *  conversation it was opened from. A chip at the top of the conversation view
 *  links back to it; it sits before the feedback banner (a fork never carries
 *  feedback, so the two never show together). */
function forkOriginBanner(conv) {
  if (!conv.fork) return null;
  const target = conv.fork.title ? '“' + conv.fork.title + '”' : 'an earlier conversation';
  return h('button', {
    class: 'origin-banner', type: 'button', 'aria-label': 'Forked from ' + target,
    onclick: () => navigate('conversation', conv.fork.conversationId),
  }, h('span', { class: 'origin-banner-text' }, 'Forked from ' + target),
     h('span', { class: 'origin-banner-arrow', 'aria-hidden': 'true' }, '›'));
}

function renderConversationBody(conv) {
  const body = document.getElementById('conv-body');
  if (!body) return;
  const folded = foldStartedInstead(conv);
  const word = conversationHeaderWord(conv);
  const head = h('div', { class: 'row-head' },
    h('span', { class: 'meta' },
      (folded.task_count === 1 ? '1 message' : folded.task_count + ' messages') + ' · ' + relativeTime(conv.updated_at)),
    h('span', { class: 'row-head-state' },
      h('span', { id: 'live-badge-slot', hidden: true }),
      h('span', { class: 'state ' + word.tone }, word.text)),
    conversationFeedbackButton(conv));
  const lines = conversationLines(conv);
  const parts = [head, h('p', { class: 'title clamp2' }, lines.title)];
  if (statusDetailText(conv.status_detail)) {
    parts.push(h('p', { class: 'status-detail', 'aria-live': 'polite' }, statusDetailText(conv.status_detail)));
  }
  if (lines.recap) parts.push(h('p', { class: 'answer clamp3' }, lines.recap));
  // WP-8: the worker-set next_action lives HERE, in the detail — list rows
  // only show a pending ask. The server already suppresses dead-thread
  // residue, so what arrives is the current instruction (or nothing).
  // AI-351: the line and its Acknowledge chip also yield while the thread has
  // a live member (conv.next_action_suppressed — the server's anyLive flag,
  // the same yield the status chip makes): a note whose own ask was answered
  // must not keep its closure affordance on screen mid-run. The note itself
  // stays in the payload and returns once the thread goes quiet.
  const setNext = String(conv.next_action || '').trim();
  if (setNext && !conv.next_action_suppressed) {
    parts.push(h('p', { class: 'detail-next' }, 'Next: ' + setNext));
    // Acknowledge inside the thread (waiting-band cleanup, 2026-09-23): the
    // same closure the row's long-press sheet offers — this conversation can
    // be marked handled right where the ask is being read. Only renders
    // while an actionable next_action stands (the payload already carries
    // server-suppressed filtering); after the POST the field is NULL and the
    // refresh drops both the line and this chip.
    parts.push(h('div', { class: 'suggest-chips' },
      h('button', {
        class: 'chip', type: 'button',
        'aria-label': 'Mark this conversation as handled', title: 'Mark this conversation as handled',
        onclick: () => acknowledgeConversation(conv),
      }, 'Done')));
  }
  // Batched provenance (WP-T4): the 'Who worked on this' chip rides INSIDE
  // .summary, after the recap; null when nothing was recorded, so legacy
  // conversations render byte-identically.
  const convProv = conversationProvenanceBlock(conv);
  if (convProv) parts.push(convProv);
  const summary = h('div', { class: 'summary' }, ...parts);
  const log = h('div', { class: 'log' }, conversationTurns(attachCoveredFollowups(groupCombinedTurns(folded))));
  viewRoot().classList.add('compact-footer'); // scroll padding for the one-row footer
  // Sharing lives in the footer's sheet since vi-19787afc4b2e — no inline
  // panel slot above the footer anymore.
  const banner = feedbackOriginBanner(conv);
  const forkBanner = forkOriginBanner(conv);
  // Scheduled-visibility (2026-11-04): one card listing this conversation's
  // armed scheduled callbacks, immediately after the origin banner and before
  // the turns. null when nothing is armed (legacy conversations unchanged).
  const schedCard = CANFAIL_S3_SCHEDULED_CARD_NEUTER ? null : scheduledCard(conv);
  // Answer annotations (WP3): the review pill rides between the log and the
  // footer — hidden at zero comments, so legacy conversations are unchanged.
  const annPill = annotationReviewPill(conv);
  body.replaceChildren(...(forkBanner ? [forkBanner] : []), ...(banner ? [banner] : []), ...(schedCard ? [schedCard] : []), summary, log, annPill, recordFooter(conv));
  // Notes and questions (2026-11-30): the top-bar button, only when the server
  // sent the notes summary; the slot empties otherwise.
  const notesSlot = document.getElementById('conv-notes-slot');
  if (notesSlot && typeof notesButton === 'function') {
    const notesBtn = notesButton(conv, 'topbar');
    notesSlot.replaceChildren(...(notesBtn ? [notesBtn] : []));
  }
  // A tapped notes-search result in another conversation: open its panel on that note.
  if (typeof notesJumpConsume === 'function') notesJumpConsume(conv);
}

/**
 * The newest answered input request across the whole conversation (by
 * answered_at), regardless of which task it belongs to. Used to place the
 * follow-up row exactly once, on the most recent answer, never per-task.
 */
function newestAnsweredRequest(conv) {
  let newest = null;
  for (const task of conv.tasks || []) {
    for (const req of task.input_requests || []) {
      if (req.status !== 'answered' || !req.answered_at) continue;
      if (!newest || Date.parse(req.answered_at) > Date.parse(newest.answered_at)) newest = req;
    }
  }
  return newest;
}

/**
 * Rendered directly under the newest answered request's "Answered" line
 * while the conversation is non-terminal (a widget answer used to strand the
 * operator with no visible way to add more). Reuses the composer's own
 * continue/steer paths (openComposer / startReplyCapture, both driven by the
 * same `conv`) rather than forking the payload logic.
 */
function followUpRow(conv) {
  return h('div', { class: 'turn-assistant', id: 'followup-row' },
    h('p', { class: 'meta' }, 'Add your follow-up'),
    h('div', { class: 'act-row' },
      h('button', {
        class: 'act act-quiet icon-btn', type: 'button',
        'aria-label': 'Type it', title: 'Type it',
        onclick: () => openComposer({ continuesTaskId: conv.latest_task_id, steer: replySteerMode(conv), conv }),
      }, keyboardIcon(18, 'currentColor')),
      h('button', {
        class: 'act act-quiet icon-btn', type: 'button',
        'aria-label': 'Record it', title: 'Record it',
        onclick: () => startReplyCapture(conv),
      }, micMark(18, 'currentColor', 0))));
}

function turnSummaryText(task) {
  if (task.result_short && task.result_short.trim()) {
    return stripAnswerMarkers(task.result_short).trim();
  }
  if (task.result_summary) {
    return plainAnswerSnippet(stripInternalLogLines(task.result_summary));
  }
  if (task.state === 'failed') {
    return newestFailureReason(task.events || []);
  }
  if (task.state === 'transcribe_failed') {
    return 'Couldn’t hear that.';
  }
  if (task.state === 'awaiting_input') {
    const pending = (task.input_requests || []).find((r) => r.status === 'pending');
    return pending && pending.prompt ? pending.prompt : 'Waiting for your input';
  }
  // WP-11: status_detail takes precedence for non-awaiting_input states
  if (task.status_detail && statusDetailText(task.status_detail)) {
    return statusDetailText(task.status_detail);
  }
  if (task.state === 'running' || task.state === 'received' || task.state === 'transcribing') {
    return 'Working on this…';
  }
  return stateWord(task.state).text;
}

function renderTurnContent(task, conv, newestAnswered, opts) {
  const hideQuestion = !!(opts && opts.hideQuestion);
  // The dedicated orchestration turn retired 2026-10-28: a detached free
  // stack waterfall run is an internal construct of the operator turn it
  // serves, and its progress renders in that turn's own work log. There is
  // no per-turn chip — the conversation's listing chip (orchestration_active)
  // is the one live-run affordance left.
  // WP-L readable triggers (2026-11-06): the said-line renders for EVERY
  // turn now — a system turn shows its trigger summary (turnRequestLabel
  // falls back to SYSTEM_TURN_LABEL) and carries the SAME feedback
  // affordance as an operator turn (grounded via feedback_about). The flag
  // now means only "the request is machine text": no original-words
  // disclosure and no exact-words affordance for it.
  const nodes = [];
  {
    const turnRequests = task.turn_requests || [];
    if (turnRequests.length >= 2) {
      for (const reqTask of turnRequests) {
        const said = h('div', { class: 'turn-said' }, sourceMark(reqTask, 14, 'currentColor', 4, 'tone-dim'), h('div', { class: 'said' }, turnRequestLabel(reqTask)), messageFeedbackButton(reqTask, conv));
        wireFeedbackGestures(said, () => openFeedbackSheet({ about: reqTask.task_id, title: turnRequestLabel(reqTask) }));
        nodes.push(said);
        if (!hideQuestion) nodes.push(...originalWordsNodes(reqTask));
        // A voice request keeps its play button inside the joined turn (a
        // covered message's recording, like any batch member's). The turn's
        // own audio row below stays single, so skip the leading copy of THIS
        // task here.
        if (reqTask.source === 'voice' && reqTask.task_id !== task.task_id) {
          nodes.push(h('div', { class: 'turn-audio act-row' }, audioPlayer(reqTask.task_id)));
        }
      }
    } else {
      const fu = task.followup;
      const queuedFu = !!fu && fu.state === 'queued';
      const said = h('div', { class: 'turn-said' + (queuedFu ? ' fu-queued-msg' : '') }, sourceMark(task, 14, 'currentColor', 4, 'tone-dim'), h('div', { class: 'said' }, turnRequestLabel(task)), queuedFu ? followupQueuedTag() : null, messageFeedbackButton(task, conv));
      wireFeedbackGestures(said, () => openFeedbackSheet({ about: task.task_id, title: turnRequestLabel(task) }));
      // Follow-ups v2: tap a follow-up for its options (long-press stays
      // feedback) — only while it has any (a settled one is just a message).
      if (fu && ['new', 'deciding', 'decided', 'queued', 'redirect_waiting', 'failed'].includes(fu.state)) {
        said.addEventListener('click', () => {
          if (suppressClickOnce) { suppressClickOnce = false; return; }
          openFollowupSheet(task, conv);
        });
      }
      if (fu) {
        const status = followupStatusNodes(task);
        nodes.push(status.length > 0 ? h('div', { class: 'fu-msg' }, said, ...status) : said);
      } else {
        nodes.push(said);
      }
      if (!hideQuestion) nodes.push(...originalWordsNodes(task));
    }
  }
  // Follow-ups v2: until the worker picks it up, a follow-up is just the
  // message and its status — no work log, no answer region.
  if (task.followup && (isPendingFollowup(task)
      || (task.state === 'done' && coveredFollowupOf(task) !== null)
      || ['removed', 'failed', 'answered_input'].includes(task.followup.state))) {
    // A waiting voice message can still be played back.
    if (task.source === 'voice') nodes.push(h('div', { class: 'turn-audio act-row' }, audioPlayer(task.task_id)));
    return nodes;
  }
  // Compact toggle button, styled and grouped like the turn's other action
  // buttons rather than a full-width native player occupying its own row —
  // audioPlayer() itself never swaps out for an <audio controls> element.
  if (task.source === 'voice') nodes.push(h('div', { class: 'turn-audio act-row' }, audioPlayer(task.task_id)));
  if (task.attachments && task.attachments.length > 0) nodes.push(attachmentsRow(task));

  const wb = workBlock(task, conv);
  if (wb) nodes.push(wb);
  // Follow-ups v2: each Ask about this turn — the question with its answer
  // right under it (the work log keeps a marker line at that moment).
  const allGlance = Array.isArray(task.glance_lines) && task.glance_lines.length > 0 ? glanceLinesOf(task) : [];
  // With answer_parts an Ask is a part or a work-log line; the under-the-log
  // block is the fallback for a payload without answer_parts only.
  const fuAsks = Array.isArray(task.answer_parts) ? [] : allGlance.filter((l) => l && l.followup);
  for (const line of fuAsks) nodes.push(followupAskBlock(line, conv));
  // Phase B (UI-4/UI-6): a WAITING message says so and offers its actions.
  if (isWaitingTask(task)) nodes.push(waitingActions(task, conv));
  // A Glance line whose target has no work log yet (a queued turn) shows under
  // the turn's waiting row (2026-11-10).
  const legacyGlance = allGlance.filter((l) => !(l && l.followup));
  if (!wb && legacyGlance.length > 0) {
    nodes.push(h('div', { class: 'work-log glance-lines' },
      ...legacyGlance.map((l, i) => glanceLineNode(task.task_id, l, i))));
  }
  // The live-view pane's mount point (AI-246) — kept hidden while the task is
  // not streaming so the empty slot never opens a gap in the turn.
  nodes.push(h('div', { id: 'live-slot-' + task.task_id, hidden: true }));

  const answerParts = answerRegionParts(task);
  // Answer provenance (WS3) rides AFTER the answer content — attached here,
  // the seam's single consumer, because answerRegionParts' body is pinned by
  // comparison-renderer.test.ts and the chip must not disturb the structured
  // /markdown seam itself. NULL worker fields → no row, legacy cards untouched.
  // Answer routing (decision 33) + provenance chip (WS3): both attached here,
  // the seam's single consumer, because answerRegionParts' body is pinned by
  // comparison-renderer.test.ts and neither may disturb the structured
  // /markdown seam itself. NULL router_* fields → no line, no chip rows;
  // legacy cards render byte-identically. Line first, chip second — the
  // placement change is default-visible, the chip is opt-in depth.
  const routingLine = answerRoutingLine(task);
  const provenanceRow = answerProvenanceRow(task);
  // Answered cards only: a running/failed card never shows a metadata-only
  // assistant block mid-run (result_summary is mandatory for a completion).
  if (routingLine && task.result_summary) answerParts.push(routingLine);
  if (provenanceRow && task.result_summary) answerParts.push(provenanceRow);
  if (task.state === 'failed') {
    answerParts.push(h('p', { class: 'answer' }, newestFailureReason(task.events || [])));
  } else if (task.state === 'transcribe_failed') {
    answerParts.push(h('p', { class: 'answer' }, 'Couldn’t hear that.'));
    answerParts.push(h('div', { class: 'act-row' },
      h('button', {
        class: 'act act-quiet icon-btn', type: 'button',
        'aria-label': 'Transcribe again', title: 'Transcribe again',
        onclick: () => retranscribeTask(task),
      }, playIcon(18, 'currentColor')),
      h('button', {
        class: 'act act-quiet icon-btn', type: 'button',
        'aria-label': 'Type it', title: 'Type it',
        onclick: () => openComposer({ continuesTaskId: conv.latest_task_id, conv }),
      }, keyboardIcon(18, 'currentColor')),
      h('button', {
        class: 'act act-quiet icon-btn', type: 'button',
        'aria-label': 'Record again', title: 'Record again',
        onclick: () => startReplyCapture(conv),
      }, micMark(18, 'currentColor', 0))));
  }
  // The turn's act-row: Copy beside the message-level flag — the flag is the
  // "this response is wrong" affordance, placed where the answer is being read.
  if (answerParts.length || task.result_summary) {
    const turnActs = task.result_summary ? [copyAnswerButton(task.result_summary, 'Copy this answer', true)] : [];
    // Notes and questions (2026-11-30): Save to notes beside Copy; the newest
    // answered turn also carries the sheet's own button. Both are null when
    // the server sent no notes summary.
    const saveNote = typeof saveToNotesButton === 'function' ? saveToNotesButton(task, conv) : null;
    if (saveNote) turnActs.push(saveNote);
    if (task.result_summary && typeof notesButton === 'function') {
      const convTasks = (conv && conv.tasks) || [];
      let newestAnsweredId = null;
      for (let i = convTasks.length - 1; i >= 0; i--) {
        if (convTasks[i].result_summary) { newestAnsweredId = convTasks[i].task_id; break; }
      }
      const notesAct = newestAnsweredId === task.task_id ? notesButton(conv, 'act') : null;
      if (notesAct) turnActs.push(notesAct);
    }
    turnActs.push(messageFeedbackButton(task, conv, 'chip'));
    // Turn timing (2026-12-06): the bare reply-time line became the full
    // readout — asked · replied · total, plus the queue clause at >= 60 s and
    // the stopped/failed forms. Sits where the bare stamp sat.
    const turnTimingLine = turnTimingLineNode(task, conv, turnTiming(task));
    if (turnTimingLine) answerParts.push(turnTimingLine);
    answerParts.push(h('div', { class: 'act-row' }, ...turnActs));
  }
  // AI-234: quick-reply chips under the answer card. Rendered only when the
  // task carries non-empty suggested items AND the conversation is
  // non-terminal (mirror followUpRow's gate — a done/failed conversation has
  // nothing natural to follow with). A short tap sends the chip's label as
  // the reply outright; a long-press (or right-click) opens the composer
  // pre-filled with the label so it can be edited before sending — same
  // continue/steer path either way, no new submit route, no new POST /tasks
  // field.
  const suggestedLabels = suggestedItemLabels(task);
  if (suggestedLabels.length && chipsStillOffered(task, conv)) {
    answerParts.push(h('div', { class: 'suggest-chips' },
      ...suggestedLabels.map((label) => {
        const chipBtn = h('button', {
          class: 'chip', type: 'button',
          onclick: () => {
            if (suppressClickOnce) { suppressClickOnce = false; return; }
            sendSuggestedReply(label, conv);
          },
        }, label);
        wireFeedbackGestures(chipBtn, () => openComposer({
          continuesTaskId: conv.latest_task_id,
          prefill: label, steer: replySteerMode(conv), conv }));
        return chipBtn;
      })));
  }
  // Turn parts (2026-11-30): the turn's answer is its parts in publication
  // order, then the final. Parts sit in SIBLING containers — never inside the
  // final's .turn-assistant (annotations anchor on its blocks) and never
  // through answerRegionParts (comparison-renderer pin). Absent answer_parts
  // (an older server, or turn_parts off) = the pre-parts layout.
  const turnParts = Array.isArray(task.answer_parts)
    ? task.answer_parts.filter((p) => p && typeof p.id === 'string' && typeof p.text === 'string' && p.text.trim() !== '')
    : [];
  const partsBefore = turnParts.filter((p) => !p.after_final);
  if (partsBefore.length) nodes.push(turnPartsBlock(task, conv, partsBefore));
  if (answerParts.length) {
    // Answer annotations (WP3): wire the tap/selection chip and re-anchor
    // stored marks on EVERY render — the 4 s poll rebuilds this container,
    // so both must run each time (no-ops until annotate-core.js loads).
    const assistant = h('div', { class: 'turn-assistant' }, ...answerParts);
    wireAnswerAnnotations(task, conv, assistant);
    applyAnswerMarks(task, assistant);
    nodes.push(assistant);
  }
  const partsAfter = turnParts.filter((p) => p.after_final);
  if (partsAfter.length) nodes.push(turnPartsBlock(task, conv, partsAfter));
  // Turn timing (2026-12-06): a cancelled turn usually has no answer content,
  // so it never enters the act-row block above — its stopped line still
  // renders, at the site the timing line would occupy.
  if (!(answerParts.length || task.result_summary)) {
    const stopLine = turnTimingLineNode(task, conv, turnTiming(task));
    if (stopLine) nodes.push(stopLine);
  }

  for (const req of task.input_requests || []) {
    if (req.status === 'pending') {
      nodes.push(widgetTurn(task.task_id, req));
    } else if (req.status === 'answered') {
      nodes.push(h('div', { class: 'turn-assistant' }, h('p', { class: 'meta' }, 'Answered · ' + clockTime(req.answered_at))));
      if (req === newestAnswered && !isTerminal(conv.state)) {
        nodes.push(followUpRow(conv));
      }
    } else if (req.status === 'expired') {
      nodes.push(settledSignInRow(req, 'This question expired.'));
    } else if (req.status === 'cancelled') {
      nodes.push(settledSignInRow(req, 'This question was cancelled.'));
    }
  }
  return nodes;
}

function renderEarlierTurnItem(task, conv, newestAnswered) {
  const taskId = task.task_id;
  const isOpen = state.expandedTurns.has(taskId) || (turnHasPhotos(task) && !state.collapsedTurns.has(taskId));

  const prompt = turnRequestLabel(task);
  const reply = turnSummaryText(task);

  const turnChevron = chevron(12, 'currentColor', 'M9 6l6 6-6 6', 'recap-chevron tone-faint');

  const header = h('button', {
    class: 'recap-item-header', type: 'button',
    'aria-expanded': isOpen ? 'true' : 'false',
    'aria-label': 'Toggle earlier message: ' + prompt,
    onclick: () => {
      if (suppressClickOnce) { suppressClickOnce = false; return; }
      // Use the same open-state computation as isOpen above, so that an
      // explicit collapsedTurns close always wins over the auto-open.
      const currentlyOpen = state.expandedTurns.has(taskId) || (turnHasPhotos(task) && !state.collapsedTurns.has(taskId));
      const nowOpen = !currentlyOpen;
      if (nowOpen) {
        state.expandedTurns.add(taskId);
        state.collapsedTurns.delete(taskId);
      } else {
        state.expandedTurns.delete(taskId);
        state.collapsedTurns.add(taskId);
      }
      header.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
      itemBody.hidden = !nowOpen;
    },
  },
    h('div', { class: 'recap-item-summary' },
      h('div', { class: 'recap-item-said' },
        sourceMark(task, 14, 'currentColor', 4, 'tone-dim'),
        h('span', { class: 'clamp3' }, prompt)),
      h('div', { class: 'recap-item-reply clamp1' }, reply)),
    h('div', { class: 'recap-item-meta' },
      (function(){
        const rts = replyTimestamp(task);
        if (rts) {
          const label = replyTimeLabel(rts);
          return h('span', { class: 'meta', title: new Date(Date.parse(rts)).toLocaleString() }, label);
        }
        return h('span', { class: 'meta' }, relativeTime(task.created_at || task.updated_at));
      })(),
      turnChevron));
  wireFeedbackGestures(header, () => openFeedbackSheet({ about: task.task_id, title: prompt }));

  // The body repeats the question in full: the header clamps it to one line
  // now, so without this the un-truncated question is shown nowhere. (The
  // body once omitted it because the header carried it unclamped.)
  const itemBody = h('div', { class: 'recap-item-body', hidden: !isOpen },
    ...renderTurnContent(task, conv, newestAnswered, { hideQuestion: !!task.system_turn }));

  // The flag is a SIBLING of the header button (a <button> in a <button> is
  // invalid HTML); styles.css positions it top-right over the cleared corner.
  return h('div', { class: 'recap-item' }, header, messageFeedbackButton(task, conv), itemBody);
}

/** Recap pagination window (tail = latest N; head = first N). Pure — no DOM,
 *  no state, no side effects. Returns slice bounds and how many rows of
 *  context remain outside the window on each side. */
function recapWindow(total, mode, shown) {
  if (mode === 'head') {
    const start = 0;
    const end = Math.min(total, shown);
    return { start, end, before: start, after: total - end };
  }
  // tail (default) — newest at the end, shown windows backward from it
  const end = total;
  const start = Math.max(0, total - shown);
  return { start, end, before: start, after: total - end };
}

function earlierRecapSection(tasks, conv, newestAnswered) {
  const convId = conv.conversation_id;
  const isOpen = state.expandedRecaps.has(convId);
  const count = tasks.length;
  const countLabel = count === 1 ? '1 earlier message' : count + ' earlier messages';

  const chevronIcon = chevron(12, 'currentColor', 'M9 6l6 6-6 6', 'recap-chevron tone-faint');
  const paging = state.recapPaging.get(convId) || { mode: 'tail', shown: RECAP_PAGE };
  state.recapPaging.set(convId, paging);

  const list = h('div', { class: 'recap-list', hidden: !isOpen });

  /** Rebuild the list's children in place from the current paging window.
   *  Replaces (not appends) so clicks never duplicate rows; the bar's
   *  open/closed state still lives in expandedRecaps and hides the whole list. */
  function paintList() {
    const page = recapWindow(count, paging.mode, paging.shown);
    const showAll = count <= RECAP_PAGE;
    const children = [];

    // Tail mode: older turns sit above the visible window.
    if (!showAll && page.before > 0 && paging.mode === 'tail') {
      const reveal = Math.min(10, page.before);
      const more = page.before;
      children.push(h('div', { class: 'recap-pager' },
        h('button', {
          type: 'button', class: 'act-quiet',
          'aria-label': 'Show ' + reveal + ' earlier messages',
          onclick: () => { paging.shown += 10; paintList(); },
        }, 'Show ' + reveal + ' earlier' + (more > reveal ? ' · ' + more + ' more' : '')),
        h('button', {
          type: 'button', class: 'act-quiet',
          'aria-label': 'Show from the beginning',
          onclick: () => { paging.mode = 'head'; paging.shown = RECAP_PAGE; paintList(); },
        }, 'From the beginning')));
    }

    // Items in chronological order (oldest at top).
    for (let i = page.start; i < page.end; i++) {
      children.push(renderEarlierTurnItem(tasks[i], conv, newestAnswered));
    }

    // Head mode: newer turns sit below the visible window.
    if (!showAll && page.after > 0 && paging.mode === 'head') {
      const reveal = Math.min(10, page.after);
      const more = page.after;
      children.push(h('div', { class: 'recap-pager' },
        h('button', {
          type: 'button', class: 'act-quiet',
          'aria-label': 'Show ' + reveal + ' later messages',
          onclick: () => { paging.shown += 10; paintList(); },
        }, 'Show ' + reveal + ' next' + (more > reveal ? ' · ' + more + ' more' : '')),
        h('button', {
          type: 'button', class: 'act-quiet',
          'aria-label': 'Jump to latest',
          onclick: () => { paging.mode = 'tail'; paging.shown = RECAP_PAGE; paintList(); },
        }, 'Jump to latest')));
    }

    list.replaceChildren(...children);
  }

  const bar = h('button', {
    class: 'recap-bar', type: 'button',
    'aria-expanded': isOpen ? 'true' : 'false',
    'aria-label': 'Toggle ' + countLabel,
    onclick: () => {
      const nowOpen = !state.expandedRecaps.has(convId);
      if (nowOpen) state.expandedRecaps.add(convId);
      else state.expandedRecaps.delete(convId);
      bar.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
      list.hidden = !nowOpen;
      if (nowOpen) paintList();
    },
  },
    h('div', { class: 'recap-bar-lead' },
      chevronIcon,
      h('span', { class: 'recap-title' }, 'Earlier conversation')),
    h('span', { class: 'recap-count' }, countLabel));

  paintList();

  return h('div', { class: 'recap-section' }, bar, list);
}

// ---------------------------------------------------------------------------
// Answer annotations (highlight-to-comment) — 2026-10-17 annotate wave, WP3.
// A selection or a tap on an answer block creates a comment (optionally a
// voice note) held in a per-task draft by annotate-core.js until the send
// path submits it. Recorded blobs live ONLY in page memory, never storage.
// annotate-core.js loads before app.js once the wave's shell bump lands;
// until then annCoreReady() degrades every entry point to a no-op so the
// current shell renders byte-identically.
// ---------------------------------------------------------------------------

const annAudioBlobs = new Map();        // ann id -> recorded Blob (page memory; mirrored to IndexedDB, WP-A7 OD-1)

// --- Durable annotation recordings (WP-A7, OD-1) ---------------------------
// IndexedDB 'vi-ann-audio' / store 'blobs', keyed by annotation id. Written by
// the recorder's stop listener, read lazily by annHydrateConversation, deleted
// on a confirmed send, on Remove and when an EMPTY highlight is dropped. EVERY
// call is wrapped (try/catch + a timeout) and degrades to the memory-only
// path — storage never blocks Save or Send, and an unavailable store answers
// 0, never throws. A failed read is NOT a verdict: only a successful read that
// finds no row marks a recording lost (annHydrateTried); a transient failure is
// retried on the next open.
const ANN_IDB_NAME = 'vi-ann-audio';
const ANN_IDB_STORE = 'blobs';
const ANN_IDB_TIMEOUT_MS = 4000;
const ANN_IDB_FAIL = { annIdbFail: true }; // sentinel: the call failed or timed out
let annIdbPromise = null;
let annIdbFailedAt = 0;                 // when the last open failed (0 = none); retried after ANN_IDB_FAIL_MEMO_MS
const ANN_IDB_FAIL_MEMO_MS = 30000;
const annHydrateTried = new Set();      // ann ids a SUCCESSFUL read found no row for (definitively not on this device)

function annIdbRun(fn, ms) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => finish(ANN_IDB_FAIL), Math.max(0, ms === undefined ? ANN_IDB_TIMEOUT_MS : ms));
    try { Promise.resolve(fn()).then(finish, () => finish(ANN_IDB_FAIL)); } catch { finish(ANN_IDB_FAIL); }
  });
}

/** The open database, or null. A failed open is NOT memoized past this call
 *  chain (the next open retries); one pass shares one attempt via the promise. */
function annIdbOpen() {
  if (annIdbPromise) return annIdbPromise;
  // A failed open is remembered briefly across passes, so a hung or blocked
  // store costs ONE deadline per send, not one per hydrate pass (WP-A7 m5).
  if (annIdbFailedAt && Date.now() - annIdbFailedAt < ANN_IDB_FAIL_MEMO_MS) return Promise.resolve(null);
  const attempt = annIdbRun(() => new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined' || !indexedDB) { resolve(null); return; }
    const req = indexedDB.open(ANN_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      try {
        const db = req.result;
        if (!db.objectStoreNames.contains(ANN_IDB_STORE)) db.createObjectStore(ANN_IDB_STORE);
      } catch { /* open will report */ }
    };
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error || new Error('idb open'));
  })).then((db) => (db && db !== ANN_IDB_FAIL ? db : null));
  annIdbPromise = attempt;
  attempt.then((db) => {
    if (!db) {
      annIdbFailedAt = Date.now();
      if (annIdbPromise === attempt) annIdbPromise = null;
      return;
    }
    annIdbFailedAt = 0;
    // A connection the browser closes or a version change kills must not stay
    // memoized: drop it so the next call reopens (WP-A7 m7).
    const drop = () => { if (annIdbPromise === attempt) annIdbPromise = null; };
    try { db.onversionchange = () => { try { db.close(); } catch { /* gone */ } drop(); }; } catch { /* best effort */ }
    try { db.onclose = drop; } catch { /* best effort */ }
  });
  return attempt;
}

/** One operation against the store. Resolves the read value (null = no row), `true`
 *  for a committed write, or ANN_IDB_FAIL on ANY failure/timeout. A write
 *  resolves on the TRANSACTION's complete, not the request's success. */
function annIdbOp(mode, op, ms) {
  return annIdbOpen().then((db) => {
    if (!db) return ANN_IDB_FAIL;
    return annIdbRun(() => new Promise((resolve, reject) => {
      const tx = db.transaction(ANN_IDB_STORE, mode);
      const req = op(tx.objectStore(ANN_IDB_STORE));
      if (mode === 'readwrite') {
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(new Error('idb tx'));
        tx.onabort = () => reject(new Error('idb tx abort'));
        req.onerror = () => reject(req.error || new Error('idb op'));
      } else {
        req.onsuccess = () => resolve(req.result === undefined ? null : req.result);
        req.onerror = () => reject(req.error || new Error('idb op'));
      }
    }), ms);
  }).catch(() => ANN_IDB_FAIL);
}

function annIdbPut(annId, blob) { return annIdbOp('readwrite', (s) => s.put(blob, annId)); }
function annIdbGet(annId, ms) { return annIdbOp('readonly', (s) => s.get(annId), ms); }
function annIdbDelete(annId) { return annIdbOp('readwrite', (s) => s.delete(annId)); }

/**
 * Re-read the recordings of the given voice annotations that are not in page
 * memory (a reload or app update since the take). ONE overall deadline covers
 * the open and every read (ANN_IDB_TIMEOUT_MS in total, never per id), and a
 * failed open ends the pass — it is not retried per id. Resolves the number
 * hydrated; storage failure answers 0. Only a read that SUCCEEDS and finds no
 * row marks an id definitively lost.
 */
async function annHydrateAnns(anns) {
  let n = 0;
  try {
    const want = (anns || []).filter((a) => a && a.voiceSecs && !annAudioBlobs.has(a.id) && !annHydrateTried.has(a.id));
    if (!want.length) return 0;
    const deadline = Date.now() + ANN_IDB_TIMEOUT_MS;
    const db = await annIdbOpen();
    if (!db) return 0; // unavailable: nothing marked, the next open retries
    for (const a of want) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const blob = await annIdbGet(a.id, left);
      if (blob === ANN_IDB_FAIL) continue;
      if (blob) { if (!annAudioBlobs.has(a.id)) { annAudioBlobs.set(a.id, blob); n += 1; } }
      else annHydrateTried.add(a.id);
    }
  } catch { /* memory-only */ }
  return n;
}

/** Hydrate every voice annotation in the conversation's drafts. */
async function annHydrateConversation(conv) {
  try {
    if (!conv || !annCoreReady()) return 0;
    const all = [];
    for (const t of conv.tasks || []) for (const a of readAnnDraft(t.task_id) || []) all.push(a);
    return await annHydrateAnns(all);
  } catch { return 0; }
}

/** Delete every stored recording that no draft owns any more — what the 30-day
 *  draft sweep (annotate-core) leaves behind, plus crash leftovers (WP-A7 m4).
 *  Runs once at boot, after the sweep. It reaps ONLY when the draft keys were
 *  read cleanly: an unreadable localStorage must never look like "no drafts". */
async function annReapOrphanRecordings() {
  try {
    if (typeof localStorage === 'undefined' || typeof ANN_DRAFT_PREFIX === 'undefined') return 0;
    const owned = new Set();
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || key.indexOf(ANN_DRAFT_PREFIX) !== 0) continue;
      const list = JSON.parse(localStorage.getItem(key)); // a malformed draft throws: no reap this boot
      if (!Array.isArray(list)) throw new Error('draft not a list');
      for (const a of list) if (a && a.id) owned.add(a.id);
    }
    const keys = await annIdbOp('readonly', (st) => st.getAllKeys());
    if (!Array.isArray(keys)) return 0;
    let n = 0;
    for (const k of keys) {
      if (owned.has(k) || annAudioBlobs.has(k)) continue;
      await annIdbDelete(k);
      n += 1;
    }
    return n;
  } catch { return 0; }
}

/** OD-2: an annotation is sendable with a typed comment or a recording. A
 *  recording counts unless a successful read proved it is not on this device
 *  (one merely not hydrated yet, or behind an unavailable store, still counts
 *  — the review row says it is not on this device and the user decides). */
function annHasContent(ann, comment) {
  const text = comment === undefined ? ann.comment : comment;
  if (String(text || '').trim()) return true;
  return !!ann.voiceSecs && (annAudioBlobs.has(ann.id) || !annHydrateTried.has(ann.id));
}

/** A draft with no comment and no voiceSecs at all — the only kind a close drops. */
function annIsEmptyDraft(ann) {
  return !String(ann.comment || '').trim() && !ann.voiceSecs;
}

/** "Comment N" labels (1-based, draft order across the conversation) of every
 *  annotation with neither a comment nor a recording. */
function annBareNames(allAnns) {
  const names = [];
  (allAnns || []).forEach((a, i) => {
    if (annHasContent(a)) return;
    const q = String(a.quote || '').replace(/\s+/g, ' ').trim();
    names.push('Comment ' + (i + 1) + (q ? ' (“' + (q.length > 40 ? q.slice(0, 40) + '…' : q) + '”)' : ''));
  });
  return names;
}

function annBareNotice(names) {
  showNotice(names.join(', ') + (names.length === 1 ? ' has' : ' have')
    + ' no comment or recording — add one or remove it before sending.');
}
const liveAnswerContainers = new Map(); // task id -> the rendered .turn-assistant
const annTaskById = new Map();          // task id -> its task payload (chip handlers need it)
let annChipEl = null;                   // the one floating "Comment" chip
let annChipHandler = null;              // what the chip's tap runs
let annSelectionTimer = null;           // the 250 ms selection debounce
let annReviewAudio = null;              // review-sheet playback element (local, never audioPlayer)
let annReviewUrl = null;                // its blob URL — revoked when the sheet closes
let annSheetOnClose = null;             // the open annotation sheet's close hook (WP-A7: drops an empty highlight)
let annSheetObserver = null;           // fires once an annotation sheet leaves the DOM
/** True from the tap that asks for the microphone until it answered: a second
 *  tap in that moment must not open a second recorder (the first would keep
 *  its stream). */
let annRecOpening = false;
let annRec = null;                      // the annotation sheet's own recorder, sheet-local

/** True only when annotate-core.js is present. Kept as ONE check so a core
 *  function rename fails loudly here instead of scattered ReferenceErrors. */
function annCoreReady() {
  return typeof normalizeAnnText === 'function'
    && typeof readAnnDraft === 'function'
    && typeof writeAnnDraft === 'function'
    && typeof findQuoteRange === 'function'
    && typeof sweepAnnDrafts === 'function';
}

/**
 * The annotation-addressable blocks of a rendered answer, in order:
 * { index, el, text } with `text` = normalizeAnnText(el.textContent). Walks
 * the .turn-assistant container's DIRECT children only — answer paragraphs,
 * answer-list items, answer tables and code blocks. Iframes, the provenance
 * and routing rows and every action row are not annotatable. A table's DOM
 * textContent has lost the `|` separators its source rows carry, so its text
 * is recovered from splitAnswerBlocks' split of the raw summary (tables in
 * source order, a running cursor keeps each recovery past the last one).
 */
function extractAnswerBlocks(task, container) {
  const blocks = [];
  if (!container) return blocks;
  const summary = task && task.result_summary ? String(task.result_summary) : '';
  let rawSrc = '';
  if (summary && typeof splitAnswerBlocks === 'function') {
    try {
      for (const b of splitAnswerBlocks(summary)) {
        rawSrc += (b && b.kind === 'code'
          ? String(b.code || '')
          : String((b && (b.text || b.html)) || '')) + '\n\n';
      }
    } catch { /* a summary that will not split — DOM text stands in */ }
  }
  const cur = { at: 0 };
  for (const el of container.children) {
    if (el.tagName === 'IFRAME') continue;
    if (el.classList.contains('answer-provenance') || el.classList.contains('answer-routing')) continue;
    if (el.classList.contains('act-row') || el.classList.contains('suggest-chips') || el.classList.contains('cmp-actions') || el.classList.contains('answer-draft')) continue;
    if (el.tagName === 'TABLE') {
      if (el.classList.contains('answer-table')) {
        blocks.push({ index: blocks.length, el, text: annRecoverTableText(rawSrc, el, cur) });
      }
      continue;
    }
    if (el.tagName === 'UL' || el.tagName === 'OL') {
      if (!el.classList.contains('answer-list')) continue;
      for (const li of el.children) {
        if (li.tagName !== 'LI') continue;
        blocks.push({ index: blocks.length, el: li, text: normalizeAnnText(li.textContent || '') });
      }
      continue;
    }
    if (el.tagName === 'PRE' && el.classList.contains('answer-pre')) {
      blocks.push({ index: blocks.length, el, text: normalizeAnnText(el.textContent || '') });
      continue;
    }
    if (el.tagName === 'P') {
      blocks.push({ index: blocks.length, el, text: normalizeAnnText(el.textContent || '') });
    }
  }
  return blocks;
}

/**
 * Recover a rendered answer table's source rows: the DOM drops the pipes
 * findQuoteRange matches against, so the block text comes from the raw
 * summary. Anchors on the table's first cell text (verbatim inside a source
 * row), then takes the anchor line plus every following pipe line. No match
 * — the DOM text stands in and an annotation on it degrades to a listed
 * orphan, never dropped.
 */
function annRecoverTableText(rawSrc, table, cur) {
  const domText = normalizeAnnText(table.textContent || '');
  if (!rawSrc) return domText;
  const cell = table.querySelector('td, th');
  const probe = String((cell && cell.textContent) || '').trim().slice(0, 40);
  if (!probe) return domText;
  let at = rawSrc.indexOf(probe, cur.at);
  if (at < 0) at = rawSrc.indexOf(probe.slice(0, 20), cur.at);
  if (at < 0) return domText;
  let lineStart = rawSrc.lastIndexOf('\n', at);
  lineStart = lineStart < 0 ? 0 : lineStart + 1;
  const anchorLine = rawSrc.slice(lineStart, (rawSrc.indexOf('\n', lineStart) + 1 || rawSrc.length + 1) - 1);
  if (anchorLine.indexOf('|') < 0) return domText;
  let end = rawSrc.indexOf('\n', lineStart);
  if (end < 0) end = rawSrc.length;
  let pos = end + 1;
  while (pos < rawSrc.length) {
    const nl = rawSrc.indexOf('\n', pos);
    const line = nl < 0 ? rawSrc.slice(pos) : rawSrc.slice(pos, nl);
    if (line.indexOf('|') < 0) break;
    end = nl < 0 ? rawSrc.length : nl;
    pos = end + 1;
  }
  cur.at = Math.max(cur.at, end);
  return normalizeAnnText(rawSrc.slice(lineStart, end));
}

/**
 * Wire one rendered answer container: a tap on a bare block opens the
 * floating Comment chip with a BLOCK-mode annotation handler (quote = the
 * block's own text). The delegated listener is per-element (`__annWired`
 * guard; the container is fresh each render, so nothing leaks). The container
 * also registers itself for the selection chip; entries whose element left
 * the DOM are dropped on the next wire-up — the notifSeen clear-and-refill
 * idiom, so the 4 s poll re-render never accumulates stale ones.
 */
function wireAnswerAnnotations(task, conv, container) {
  if (!container || !annCoreReady()) return;
  for (const [id, c] of liveAnswerContainers) {
    if (!c.isConnected) liveAnswerContainers.delete(id);
  }
  annTaskById.set(task.task_id, task);
  liveAnswerContainers.set(task.task_id, container);
  // Save to notes beside Comment (2026-11-30): a per-container builder the
  // selection path reads too; undefined when the server sent no notes summary.
  const notesExtra = (quote) => (typeof notesFeatureOn === 'function' && notesFeatureOn(conv) && typeof openNoteEditor === 'function'
    ? { saveToNotes: () => openNoteEditor(conv, { text: quote, from: 'turn', taskId: task.task_id }) }
    : undefined);
  container.__annNotesExtra = notesExtra;
  if (container.__annWired) return;
  container.__annWired = true;
  container.addEventListener('click', (e) => {
    if (e.target.closest('a, button, .chip, .act-row, .cmp-act, .suggest-chips, .answer-provenance, .answer-routing, iframe')) return;
    const sel = window.getSelection ? window.getSelection() : null;
    if (sel && !sel.isCollapsed) return;
    if (suppressClickOnce) { suppressClickOnce = false; return; }
    const markEl = e.target.closest('mark.ann-mark');
    if (markEl && markEl.dataset.annId) {
      const existing = (readAnnDraft(task.task_id) || []).find((a) => a.id === markEl.dataset.annId);
      if (existing) {
        hideAnnChip();
        openAnnotationSheet(task, existing);
        return;
      }
    }
    const block = extractAnswerBlocks(task, container).find((b) => b.el.contains(e.target));
    if (!block) return;
    hideAnnChip();
    showAnnChip(block.el.getBoundingClientRect(), () => {
      createAnnotation(task, 'block', block.text, '', '', block.index);
    }, notesExtra(block.text));
  });
}

/** Debounced 250 ms (module-level timer): selection events fire continuously
 *  while dragging; only the settled position earns a chip reposition. */
function onSelectionChanged() {
  if (annSelectionTimer) clearTimeout(annSelectionTimer);
  annSelectionTimer = setTimeout(annHandleSelection, 250);
}

function annHandleSelection() {
  annSelectionTimer = null;
  hideAnnChip();
  if (state.view !== 'conversation' || !window.getSelection) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
  const quote = normalizeAnnText(sel.toString() || '').trim();
  if (!quote) return;
  const anchor = sel.anchorNode;
  let owner = null;
  let taskId = null;
  for (const [id, c] of liveAnswerContainers) {
    if (c.isConnected && anchor && c.contains(anchor)) { owner = c; taskId = id; break; }
  }
  if (!owner) return;
  const task = annTaskById.get(taskId);
  if (!task) return;
  const ctx = annSelectionContext(task, owner, sel, quote);
  showAnnChip(sel.getRangeAt(0).getBoundingClientRect(), () => {
    createAnnotation(task, 'selection', ctx.quote, ctx.before, ctx.after, ctx.blockIndex);
  }, typeof owner.__annNotesExtra === 'function' ? owner.__annNotesExtra(ctx.quote) : undefined);
}

/**
 * The quote plus up to 32 normalized characters of surrounding context.
 * Pragmatic indexOf derivation (reported): the quote is located inside its
 * containing block's normalized text and before/after slice out from that
 * offset — exact in the common case; when the quote does not index, the
 * context is empty and findQuoteRange still matches on the quote alone.
 */
function annSelectionContext(task, container, sel, quote) {
  const range = sel.getRangeAt(0);
  const node = range.startContainer.nodeType === 3
    ? range.startContainer.parentNode : range.startContainer;
  const blocks = extractAnswerBlocks(task, container);
  const block = blocks.find((b) => b.el === node) || blocks.find((b) => b.el.contains(node));
  if (!block) return { quote, before: '', after: '', blockIndex: -1 };
  const at = block.text.indexOf(quote);
  return {
    quote,
    before: at > 0 ? block.text.slice(Math.max(0, at - 32), at) : '',
    after: at >= 0 ? block.text.slice(at + quote.length, at + quote.length + 32) : '',
    blockIndex: block.index,
  };
}

/** The one floating "Comment" chip (fixed position on document.body,
 *  clamped to the viewport). The handler is captured at SHOW time — the tap
 *  that presses the chip collapses the selection, so the quote/context must
 *  already be in hand. */
function showAnnChip(rect, handler, extra) {
  if (!annChipEl) {
    annChipEl = h('button', {
      class: 'ann-chip', type: 'button',
      'aria-label': 'Comment on the selected text',
    }, 'Comment');
    annChipEl.addEventListener('click', (e) => {
      e.stopPropagation();
      const fn = annChipHandler;
      hideAnnChip();
      if (fn) fn();
    });
    document.body.appendChild(annChipEl);
  }
  annChipHandler = handler;
  // Optional second chip (2026-11-30): Save to notes beside Comment. It rides
  // the main chip element so hideAnnChip removes both.
  const saveToNotes = extra && typeof extra.saveToNotes === 'function' ? extra.saveToNotes : null;
  if (saveToNotes) {
    if (!annChipEl.__notesEl) {
      const notesChip = h('button', { class: 'ann-chip ann-chip-notes', type: 'button', 'aria-label': 'Save to notes' }, 'Save to notes');
      notesChip.addEventListener('click', (e) => {
        e.stopPropagation();
        const fn = annChipEl && annChipEl.__notesHandler;
        hideAnnChip();
        if (fn) fn();
      });
      document.body.appendChild(notesChip);
      annChipEl.__notesEl = notesChip;
    }
    annChipEl.__notesHandler = saveToNotes;
  } else if (annChipEl.__notesEl) {
    annChipEl.__notesEl.remove();
    annChipEl.__notesEl = null;
    annChipEl.__notesHandler = null;
  }
  const margin = 8;
  const w = annChipEl.offsetWidth;
  const hgt = annChipEl.offsetHeight;
  const notesW = annChipEl.__notesEl ? annChipEl.__notesEl.offsetWidth : 0;
  const pairW = w + (notesW ? 8 + notesW : 0);
  let x = rect.left + rect.width / 2 - pairW / 2;
  // BELOW the selection (+12px clears the selection handles): the space ABOVE
  // it is where the phone's native Copy/Share menu renders, and the chip used
  // to hide underneath that popup (operator report 2026-10-17).
  let y = rect.bottom + 12;
  x = Math.max(margin, Math.min(x, window.innerWidth - pairW - margin));
  y = Math.max(margin, Math.min(y, window.innerHeight - hgt - margin));
  annChipEl.style.left = Math.round(x) + 'px';
  annChipEl.style.top = Math.round(y) + 'px';
  if (annChipEl.__notesEl) {
    annChipEl.__notesEl.style.left = Math.round(x + w + 8) + 'px';
    annChipEl.__notesEl.style.top = Math.round(y) + 'px';
  }
}

function hideAnnChip() {
  if (annChipEl) {
    if (annChipEl.__notesEl) annChipEl.__notesEl.remove();
    annChipEl.remove();
    annChipEl = null;
    annChipHandler = null;
  }
}

/**
 * Build the annotation, persist the draft IMMEDIATELY — the 4 s poll may
 * re-render before the sheet closes, and a comment must survive it — then
 * open the comment sheet.
 */
function createAnnotation(task, mode, quote, before, after, blockIndex) {
  const ann = {
    id: 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    taskId: task.task_id,
    mode,
    quote,
    before: before || '',
    after: after || '',
    blockIndex: typeof blockIndex === 'number' ? blockIndex : -1,
    createdAt: Date.now(),
  };
  const anns = readAnnDraft(task.task_id) || [];
  anns.push(ann);
  writeAnnDraft(task.task_id, anns);
  openAnnotationSheet(task, ann);
}

/**
 * The comment sheet: the clamped quote, a comment textarea, a sheet-local
 * voice recorder and Remove/Save. The recorder never touches state.capture —
 * it is disabled outright while the main capture holds the mic or the
 * browser lacks MediaRecorder. Save/Remove rewrite the draft by id (a draft
 * read returns fresh objects — the sheet's copy is not the stored one).
 */
function openAnnotationSheet(task, ann) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  hideAnnChip();
  // A voiceSecs draft whose blob is gone (page reload since the recording)
  // says so honestly at open — the voice part will not send; the comment will.
  // Not looked up yet (a reload since the take): hydrate first, below — the
  // notice only follows a read that proved the recording is not here.
  if (!(ann.voiceSecs && !annAudioBlobs.has(ann.id) && !annHydrateTried.has(ann.id))) {
    if (ann.voiceSecs && !annAudioBlobs.has(ann.id)) annLostVoiceNotice();
  }
  const canRecord = !state.capture
    && typeof MediaRecorder !== 'undefined'
    && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const textarea = h('textarea', { class: 'field', 'aria-label': 'Your comment' });
  if (ann.comment) textarea.value = ann.comment;
  const recStatus = h('span', { class: 'sheet-secondary' },
    annAudioBlobs.has(ann.id) ? 'Voice note ready' : '');
  const recBtn = h('button', {
    class: 'mic-btn mic-btn-inline', type: 'button',
    'aria-label': 'Record a voice comment',
    title: canRecord ? 'Record a voice comment' : 'Recording is unavailable right now',
    disabled: canRecord ? null : true,
  }, micMark(20, 'currentColor', 0));
  const save = h('button', { class: 'act act-primary', type: 'button', 'aria-label': 'Save comment' }, 'Save');
  // OD-2: Save stays disabled until there is a typed comment or a recording
  // (a take in progress counts — Save stops it first), with a plain hint.
  const saveHint = h('p', { class: 'sheet-secondary ann-save-hint' });
  const syncSave = () => {
    const recording = !!(annRec && annRec.annId === ann.id);
    const cur = (readAnnDraft(task.task_id) || []).find((a) => a.id === ann.id) || ann; // the sheet's ann copy is stale after a take
    const ok = recording || annHasContent(cur, textarea.value);
    save.disabled = !ok;
    if (ok) saveHint.replaceChildren(); else saveHint.replaceChildren(document.createTextNode('Type a comment or record one to save.'));
    saveHint.hidden = ok;
  };
  textarea.addEventListener('input', syncSave);
  recBtn.addEventListener('click', () => {
    if (annRec) { annStopRecording().then(syncSave); return; }
    const started = annStartRecording(recBtn, recStatus, ann);
    if (started) started.then(syncSave);
  });
  syncSave();
  if (ann.voiceSecs && !annAudioBlobs.has(ann.id) && !annHydrateTried.has(ann.id)) {
    annHydrateAnns([ann]).then(() => {
      if (annAudioBlobs.has(ann.id)) { recStatus.textContent = 'Voice note ready'; syncSave(); }
      else if (annHydrateTried.has(ann.id)) annLostVoiceNotice();
    }).catch(() => {});
  }
  const remove = h('button', { class: 'act act-quiet', type: 'button', 'aria-label': 'Remove this comment' }, 'Remove');
  scrimEl = h('div', { class: 'scrim' });
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Comment on the answer',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Comment')),
    h('p', { class: 'ann-quote clamp2' }, ann.quote || ''),
    textarea,
    h('div', { class: 'ann-rec-row' }, recBtn, recStatus),
    saveHint,
    h('div', { class: 'act-row' }, remove, save));
  save.addEventListener('click', () => {
    save.disabled = true;
    annSaveComment(task, ann, textarea.value.trim()).finally(syncSave);
  });
  remove.addEventListener('click', async () => {
    await annStopRecording();
    writeAnnDraft(task.task_id, (readAnnDraft(task.task_id) || []).filter((a) => a.id !== ann.id));
    annAudioBlobs.delete(ann.id);
    annIdbDelete(ann.id);
    closeSheet();
    annRefreshConversation();
  });
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  // OD-2: a highlight closed WITHOUT Save and with nothing in it is not kept
  // as a draft (a take still stopping is awaited first — it counts).
  annArmSheetCleanup(() => {
    const drop = () => {
      const list = readAnnDraft(task.task_id) || [];
      const cur = list.find((a) => a.id === ann.id);
      // Only a draft with no comment AND no voiceSecs is empty: a voice draft
      // whose blob is merely not hydrated yet is never dropped, and its stored
      // recording is never deleted here (WP-A7 M1).
      if (!cur || !annIsEmptyDraft(cur)) return;
      writeAnnDraft(task.task_id, list.filter((a) => a.id !== ann.id));
      annAudioBlobs.delete(ann.id);
      annIdbDelete(ann.id);
      annRefreshConversation();
    };
    if (annRec && annRec.annId === ann.id) annRec.done.then(drop); else drop();
  });
  textarea.focus();
}

/**
 * The annotation sheet's own small recorder (the capture stack's
 * getUserMedia/MediaRecorder pattern, sheet-local). The `stop` listener is
 * the ONLY writer of an annotation's voiceSecs and blob: it lands the blob in
 * annAudioBlobs keyed by the annotation id (page memory only) and patches the
 * per-recording seconds into the draft — but only while the draft still holds
 * that annotation, so a Remove awaiting the stop is never resurrected. Every
 * caller that changes the draft awaits `entry.done` first.
 */
function annStartRecording(button, status, ann) {
  if (annRec || annRecOpening || state.capture || typeof MediaRecorder === 'undefined'
    || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
  annRecOpening = true;
  // The sheet that asked. If it is gone by the time the microphone answers
  // (closed, saved, removed or replaced), nobody is waiting for this take.
  const sheet = sheetEl;
  // The microphone this attempt opened, until the take is live: if the take
  // cannot start, it must not stay open in the background.
  let opened = null;
  return navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
    if (sheetEl !== sheet) {
      // Released here, before `opened` is set: no take, nothing to keep.
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    opened = stream;
    const rec = new MediaRecorder(stream);
    const chunks = [];
    const entry = {
      rec, annId: ann.id, taskId: ann.taskId, button, status,
      startedAt: Date.now(), done: null, resolveDone: null,
    };
    entry.done = new Promise((resolve) => { entry.resolveDone = resolve; });
    rec.addEventListener('dataavailable', (ev) => {
      if (ev.data && ev.data.size) chunks.push(ev.data);
    });
    rec.addEventListener('stop', () => {
      stream.getTracks().forEach((t) => t.stop());
      const secs = Math.max(1, Math.round((Date.now() - entry.startedAt) / 1000));
      const draft = readAnnDraft(entry.taskId) || [];
      if (chunks.length && draft.some((a) => a.id === entry.annId)) {
        const recorded = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
        annAudioBlobs.set(entry.annId, recorded);
        annIdbPut(entry.annId, recorded); // OD-1: durable copy; never throws, never awaited
        annPatchDraftVoice(entry.taskId, entry.annId, secs);
      }
      if (entry.stopTick) { entry.stopTick(); entry.stopTick = null; }
      if (annRec === entry) {
        annRec = null;
        recordButtonPaint(button, 'idle', 'Record again');
        if (status) status.textContent = 'Voice note ready — ' + annFmtSecs(secs);
      }
      annRefreshConversation();
      entry.resolveDone();
    });
    rec.start(1000);
    annRec = entry; // only a take that started is the live one: a start that fails leaves none behind
    opened = null; // the take owns its stream from here; its stop listener releases it
    recordButtonPaint(button, 'recording', 'Record again');
    if (status) {
      status.textContent = recordElapsedText(entry.startedAt);
      entry.stopTick = recordTicker(() => {
        if (annRec !== entry) { entry.stopTick(); entry.stopTick = null; return; }
        status.textContent = recordElapsedText(entry.startedAt);
      });
    }
  }).catch(() => {
    if (opened) opened.getTracks().forEach((t) => t.stop());
    if (status) status.textContent = 'Microphone unavailable.';
  }).finally(() => {
    annRecOpening = false;
  });
}

function annStopRecording() {
  if (!annRec) return Promise.resolve();
  const entry = annRec;
  try { entry.rec.stop(); } catch { entry.resolveDone(); }
  return entry.done;
}

/** Write one recording's seconds onto its draft entry; a missing entry (the
 *  annotation was removed while the recorder was stopping) is a no-op. */
function annPatchDraftVoice(taskId, annId, secs) {
  const list = readAnnDraft(taskId) || [];
  const at = list.findIndex((a) => a.id === annId);
  if (at < 0) return;
  list[at] = Object.assign({}, list[at], { voiceSecs: secs });
  writeAnnDraft(taskId, list);
}

/**
 * Save the comment sheet: the recorder stops FIRST and its listener has
 * written voiceSecs, then only the comment is written (voiceSecs is never
 * touched here — the stop listener owns it), then the sheet closes.
 */
async function annSaveComment(task, ann, comment) {
  await annStopRecording();
  const list = readAnnDraft(task.task_id) || [];
  const at = list.findIndex((a) => a.id === ann.id);
  // OD-2 defensive guard: the sheet disables Save without content, but the
  // function is the seam — a bare annotation is never written as saved.
  if (at >= 0 && !annHasContent(list[at], comment)) {
    showNotice('Add a comment or record one before saving.');
    return;
  }
  if (at >= 0) {
    list[at] = Object.assign({}, list[at], { comment: comment || undefined });
  }
  writeAnnDraft(task.task_id, list);
  closeSheet();
  annRefreshConversation();
  annConvNotice(annAudioBlobs.has(ann.id) ? 'Comment saved with your voice note.' : 'Comment saved.');
}

/**
 * Re-anchor the conversation's stored annotations onto this container.
 * clearAnswerMarks first (a still-attached container must not double-wrap),
 * then findQuoteRange locates each annotation in normalized block space and
 * the DOM wrap re-finds it with case-insensitive whitespace-tolerant
 * matching. A table block never wraps (no single text run spans its cells)
 * and text under a link or button is excluded from the walk — the
 * annotation still counts either way; a quote that no longer matches stays
 * listed without a mark, never dropped.
 */
function applyAnswerMarks(task, container) {
  if (!container || !annCoreReady()) return;
  clearAnswerMarks(container);
  const anns = readAnnDraft(task.task_id);
  if (!anns || !anns.length) return;
  const blocks = extractAnswerBlocks(task, container);
  for (const ann of anns) {
    const at = findQuoteRange(blocks, ann.quote, ann.before, ann.after, ann.blockIndex);
    if (!at) continue; // orphan — stays listed
    const block = blocks[at.blockIndex];
    if (!block || block.el.tagName === 'TABLE') continue;
    annWrapQuote(block.el, at.start, at.end, block.text, ann.quote, ann.id);
  }
}

/** Unwrap every existing .ann-mark in the container and rejoin the text. */
function clearAnswerMarks(container) {
  if (!container) return;
  for (const mark of Array.from(container.querySelectorAll('mark.ann-mark'))) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    mark.remove();
    parent.normalize();
  }
}

/**
 * Wrap the quote's occurrence in <mark class="ann-mark"> via a text-node
 * walk. `nStart`/`nEnd` are findQuoteRange's offsets into the block's
 * NORMALIZED text (the occurrence its before/after context disambiguated) —
 * normalized space is mapped back onto the raw concatenated text-node text
 * (each whitespace run renders once, anchored at its first raw character),
 * so the SECOND "alpha beta" gets the mark when the second is the one the
 * context picked. Nodes under a link or button never enter the walk, so
 * when the walk's normalized text disagrees with the block's (a link inside
 * the block), the fallback wraps the first occurrence of the quote — the
 * pre-fix behavior, same cosmetic degradation. A quote that matches nothing
 * wraps nothing; a boundary node is split rather than wrapped whole.
 */
function annWrapQuote(blockEl, nStart, nEnd, blockText, quote, annId) {
  if (!(nEnd > nStart)) return;
  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      let p = n.parentNode;
      while (p && p !== blockEl) {
        if (p.tagName === 'A' || p.tagName === 'BUTTON') return NodeFilter.FILTER_REJECT;
        p = p.parentNode;
      }
      return n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  const nodes = [];
  let cur;
  while ((cur = walker.nextNode())) nodes.push(cur);
  let full = '';
  const starts = nodes.map((n) => { const at = full.length; full += n.nodeValue; return at; });
  // normalizeAnnText applied to `full`, with a per-character map back to raw
  // offsets (a collapsed whitespace run maps to its first raw character).
  let nfull = '';
  const map = [];
  let i = 0;
  while (i < full.length) {
    if (/\s/.test(full[i])) {
      const runStart = i;
      while (i < full.length && /\s/.test(full[i])) i += 1;
      nfull += ' ';
      map.push(runStart);
    } else {
      nfull += full[i];
      map.push(i);
      i += 1;
    }
  }
  while (nfull.startsWith(' ')) { nfull = nfull.slice(1); map.shift(); }
  while (nfull.endsWith(' ')) { nfull = nfull.slice(0, -1); map.pop(); }
  if (!nfull.length) return;
  let qStart;
  let qEnd;
  if (typeof blockText === 'string'
    && normalizeAnnText(blockText) === nfull
    && nStart >= 0 && nEnd <= nfull.length) {
    // Main path: the walk saw the whole block — the disambiguated offsets
    // apply verbatim.
    qStart = map[nStart];
    qEnd = nEnd < nfull.length ? map[nEnd] : full.length;
  } else {
    // Fallback: the walk is a subset of the block (link/button inside) —
    // first occurrence of the quote in the walk's own normalized text.
    const nq = normalizeAnnText(quote || '');
    const at = nq ? nfull.indexOf(nq) : -1;
    if (at < 0) return;
    qStart = map[at];
    qEnd = at + nq.length < nfull.length ? map[at + nq.length] : full.length;
  }
  for (let i = nodes.length - 1; i >= 0; i--) {
    const nStart = starts[i];
    const nEnd = nStart + nodes[i].nodeValue.length;
    if (nEnd <= qStart || nStart >= qEnd) continue;
    const n = nodes[i];
    const s = Math.max(0, qStart - nStart);
    const e = Math.min(n.nodeValue.length, qEnd - nStart);
    n.splitText(e); // tail — stays put
    const mid = n.splitText(s); // the matched middle
    const mark = document.createElement('mark');
    mark.className = 'ann-mark';
    if (typeof annId === 'string' && annId) mark.dataset.annId = annId;
    n.parentNode.insertBefore(mark, mid);
    mark.appendChild(mid);
  }
}

/**
 * Stateless, rebuilt on every conversation render: the total draft comments
 * across the conversation's tasks. Hidden at zero (a real element, not null
 * — replaceChildren would stringify null into the DOM). The tap opens the
 * review sheet.
 */
function annotationReviewPill(conv) {
  let total = 0;
  if (annCoreReady()) {
    for (const t of conv.tasks || []) {
      const anns = readAnnDraft(t.task_id);
      if (anns) total += anns.length;
    }
  }
  if (!total) return h('span', { class: 'ann-review-pill', hidden: true });
  const label = total === 1 ? '1 comment — review and send' : total + ' comments — review and send';
  return h('button', {
    class: 'ann-review-pill', type: 'button',
    'aria-label': label,
    onclick: () => {
      if (suppressClickOnce) { suppressClickOnce = false; return; }
      openAnnotationReviewSheet(conv);
    },
  }, label);
}

/** Swap the pill in place after a Save/Remove — a full conversation re-render
 *  would disturb scroll and selection for one chip's label. */
function refreshAnnotationPill(conv) {
  const body = document.getElementById('conv-body');
  if (!body || !conv) return;
  const old = body.querySelector('.ann-review-pill');
  const next = annotationReviewPill(conv);
  if (old) old.replaceWith(next);
  else if (!next.hidden) body.insertBefore(next, body.lastElementChild || null);
}

/** Refresh the marks on every live answer container plus the review pill —
 *  the two surfaces a comment Save/Remove changes. */
function annRefreshConversation() {
  for (const [taskId, c] of liveAnswerContainers) {
    const task = annTaskById.get(taskId);
    if (task && c.isConnected) applyAnswerMarks(task, c);
  }
  if (state.conversation) refreshAnnotationPill(state.conversation);
}

/** The conversation view's own notice slot (aria-live polite on the slot
 *  already); falls back to a toast when the slot is not in the DOM. */
function annConvNotice(text) {
  const slot = document.getElementById('conv-notice-slot');
  if (slot) slot.replaceChildren(notice(text));
  else showNotice(text);
}

/** m:ss — the voice chip and the recorder status (the sheet timer's format). */
function annFmtSecs(secs) {
  const s = Math.max(0, Math.round(secs || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/** Local playback for the review sheet's voice chips — its OWN audio element
 *  and blob URL, never the app's audioPlayer/stopAudioFor map; one at a
 *  time, revoked the moment it stops or the sheet closes. */
function annPlayVoice(ann) {
  annStopReviewAudio();
  const blob = annAudioBlobs.get(ann.id);
  if (!blob) return;
  annReviewUrl = URL.createObjectURL(blob);
  annReviewAudio = new Audio(annReviewUrl);
  annReviewAudio.__annId = ann.id;
  annReviewAudio.addEventListener('ended', () => annStopReviewAudio());
  annReviewAudio.play().catch(() => annStopReviewAudio());
}

function annStopReviewAudio() {
  if (annReviewAudio) {
    try { annReviewAudio.pause(); } catch { /* already stopped */ }
    annReviewAudio = null;
  }
  if (annReviewUrl) {
    try { URL.revokeObjectURL(annReviewUrl); } catch { /* already revoked */ }
    annReviewUrl = null;
  }
}

/**
 * One-shot sheet cleanup that covers EVERY close path — scrim tap, Save/
 * Remove, Escape through the shared key handler: watch body childList while
 * an annotation sheet is up; the moment sheetEl is gone, release the sheet's
 * recorder and the review playback and disarm. Event-driven, no polling
 * timer, and closeSheet itself stays untouched (not this WP's contract).
 */
function annArmSheetCleanup(onClose) {
  if (annSheetObserver) annSheetObserver.disconnect();
  // A sheet replaced by another (no close observed) still owes its close hook.
  if (annSheetOnClose) { const prior = annSheetOnClose; annSheetOnClose = null; try { prior(); } catch { /* best effort */ } }
  annSheetOnClose = onClose || null;
  annSheetObserver = new MutationObserver(() => {
    if (sheetEl) return;
    if (annSheetObserver) { annSheetObserver.disconnect(); annSheetObserver = null; }
    const hook = annSheetOnClose;
    annSheetOnClose = null;
    const stopped = annStopRecording();
    annStopReviewAudio();
    if (hook) { try { hook(); } catch { /* best effort */ } }
    return stopped;
  });
  annSheetObserver.observe(document.body, { childList: true });
}

/** One review row: quote, comment, voice chip (disabled off-device — blobs
 *  are page-memory only) and Remove, which splices, repaints the sheet in
 *  place and refreshes marks + pill. */
function annReviewRow(task, ann, rerender) {
  const blob = annAudioBlobs.get(ann.id);
  // Only a voice annotation carries a voice element: a text-only comment
  // showed a dead 0:00 chip before. A blob-less voice draft says plainly that
  // it sends without its audio instead of offering a playing control.
  let voice = null;
  if (ann.voiceSecs) {
    voice = blob
      ? h('button', {
        class: 'ann-voice-chip', type: 'button',
        'aria-label': 'Play voice comment',
        title: 'Play voice comment',
        onclick: () => {
          if (annReviewAudio && annReviewAudio.__annId === ann.id) { annStopReviewAudio(); return; }
          annPlayVoice(ann);
        },
      }, micMark(14, 'currentColor', 0, 'tone-dim'), annFmtSecs(ann.voiceSecs))
      : h('p', { class: 'ann-voice-lost' }, 'Recording not on this device — it sends without it');
  }
  const edit = h('button', {
    class: 'act act-quiet', type: 'button', 'aria-label': 'Edit comment',
    onclick: () => { annStopReviewAudio(); openAnnotationSheet(task, ann); },
  }, 'Edit');
  return h('div', { class: 'ann-review-row' },
    h('p', { class: 'ann-quote clamp2' }, ann.quote || ''),
    ann.comment ? h('p', { class: 'ann-comment' }, ann.comment) : null,
    voice,
    h('div', { class: 'act-row' }, edit, h('button', {
      class: 'act act-quiet', type: 'button',
      'aria-label': 'Remove comment',
      onclick: () => {
        annStopReviewAudio();
        writeAnnDraft(task.task_id, (readAnnDraft(task.task_id) || []).filter((a) => a.id !== ann.id));
        annAudioBlobs.delete(ann.id);
        annIdbDelete(ann.id);
        rerender();
        annRefreshConversation();
      },
    }, 'Remove')));
}

/**
 * Every comment across the conversation, grouped by turn, with local voice
 * playback and a dim preview of the reply text the send path submits.
 * Sending rides submitAnnotationReply behind a typeof guard — until that
 * function lands (next package) the button says so honestly instead.
 */
function openAnnotationReviewSheet(conv) {
  const any = (conv.tasks || []).some((t) => {
    const a = annCoreReady() ? readAnnDraft(t.task_id) : null;
    return a && a.length;
  });
  if (!any) return;
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  hideAnnChip();
  annStopReviewAudio();
  const rowsWrap = h('div', { class: 'ann-review-rows' });
  const preview = h('pre', { class: 'ann-sheet-preview' });
  const renderRows = () => {
    const rows = [];
    const allAnns = [];
    let lastTaskId = null;
    for (const t of conv.tasks || []) {
      const anns = readAnnDraft(t.task_id);
      if (!anns || !anns.length) continue;
      for (const ann of anns) {
        if (t.task_id !== lastTaskId) {
          lastTaskId = t.task_id;
          rows.push(h('p', { class: 'ann-review-turn' }, turnSummaryText(t) || 'Message'));
        }
        allAnns.push(ann);
        rows.push(annReviewRow(t, ann, renderRows));
      }
    }
    if (!allAnns.length) { closeSheet(); return; } // the last Remove closes
    rowsWrap.replaceChildren(...rows);
    // The preview composes from the SEND-SET (voiceSecs stripped where the
    // blob is gone) — it must show exactly the text a send will carry, never
    // a phantom 🎙 line for audio the page no longer holds.
    const sendSet = annSendSet(allAnns);
    preview.replaceChildren(document.createTextNode(
      typeof buildAnnotationReplyText === 'function'
        ? buildAnnotationReplyText(sendSet.anns, '')
        : ''));
  };
  renderRows();
  // OD-1: recordings from before a reload come back lazily; repaint the rows
  // (voice chips, preview) once any arrive.
  annHydrateConversation(conv).then((n) => { if (n && sheetEl) renderRows(); }).catch(() => {});
  const send = h('button', {
    class: 'act act-primary', type: 'button', 'aria-label': 'Send comments',
    onclick: () => {
      if (typeof submitAnnotationReply !== 'function') {
        showNotice('Sending arrives with the next package — comments are saved.');
        return;
      }
      // In-flight guard: the stitch + upload window is seconds to minutes;
      // a second tap in it must not duplicate the whole reply (the wave's
      // other send path guards the same window with send.disabled).
      send.disabled = true;
      // OD-2: refuse a bare annotation and name it (after hydration, so a
      // recording still on its way from storage is not mistaken for bare).
      Promise.resolve(annHydrateConversation(conv)).then(() => {
        const live = (state.conversation && state.conversation.conversation_id === conv.conversation_id) ? state.conversation : conv;
        const all = [];
        for (const t of live.tasks || []) for (const a of readAnnDraft(t.task_id) || []) all.push(a);
        const bare = annBareNames(all); // sheet order, so the number matches the row's position
        if (bare.length) { annBareNotice(bare); return; }
        return submitAnnotationReply(conv);
      })
        .catch(() => { /* submitAnnotationReply reports its own failures */ })
        .finally(() => { send.disabled = false; }); // success closed the sheet — a re-enable is inert
    },
  }, 'Send');
  scrimEl = h('div', { class: 'scrim' });
  sheetEl = h('div', {
    class: 'sheet ann-review-sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Review your comments',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Your comments')),
    rowsWrap,
    preview,
    h('div', { class: 'act-row' }, send));
  scrimEl.addEventListener('click', closeSheet);
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  annArmSheetCleanup();
}

// --- Annotation submission (WP4) ---

/**
 * The SEND-SET: the annotations a send will actually carry, in draft order.
 * A recorded blob lives only in page memory — a page reload between record
 * and send leaves the draft's voiceSecs with no audio anywhere. Every such
 * annotation gets its voiceSecs STRIPPED here (the typed comment still
 * sends), so buildAnnotationReplyText never renders an 🎙 line the stitched
 * audio will not answer. The stitched WAV carries one RIFF `cue ` point per
 * voice slot (each note's start sample), and pa's transcription step slices
 * it at those offsets so `task_transcribe.py` can splice each per-slot
 * transcript into its own 🎙 line — a phantom slot line would shift every
 * transcript onto the wrong quote. `lost` counts the stripped annotations so
 * each send attempt (and each comment-sheet open) can say so honestly.
 */
function annSendSet(allAnns) {
  const anns = [];
  let lost = 0;
  for (const a of allAnns || []) {
    if (a.voiceSecs && !annAudioBlobs.has(a.id)) {
      anns.push(Object.assign({}, a, { voiceSecs: undefined }));
      lost += 1;
    } else {
      anns.push(a);
    }
  }
  return { anns, lost };
}

/** The one reload-lost-audio honesty line, shown once per send attempt. */
function annLostVoiceNotice() {
  showNotice('A recording didn’t survive the page reload — it will send without its voice. Record it again if it matters.');
}

/**
 * Send the conversation's annotations as one reply: the text annotate-core
 * composes from the drafts, plus — when any voice note was recorded on THIS
 * device (blobs live only in page memory) — the notes stitched into one WAV
 * sent as the reply's audio. Everything rides the ordinary createTask
 * continuation path. FAILURE KEEPS EVERYTHING: drafts and blobs are cleared
 * only AFTER a confirmed send — the annotations themselves are the
 * durability. Drafts are re-read here at SEND time, never taken from the
 * review sheet's copy, and the steer mode is recomputed at SEND time too.
 */
async function submitAnnotationReply(conv) {
  // Resolve the conversation at SEND time: the sheet was opened on a copy that
  // may have gone terminal while this conversation kept running. Steer and
  // continues come from that freshest poll copy (the sheet survives a
  // re-render on document.body).
  const live = (state.conversation && state.conversation.conversation_id === conv.conversation_id) ? state.conversation : conv;
  const steer = replySteerMode(live); // recomputed at SEND time from the freshest poll copy
  // gather annotations across live.tasks in createdAt order
  const anns = [];
  for (const t of live.tasks || []) {
    for (const a of readAnnDraft(t.task_id) || []) anns.push(a);
  }
  anns.sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0));
  if (!anns.length) return;
  // OD-1: bring back recordings a reload left in storage before judging them.
  await annHydrateConversation(live);
  // OD-2 defensive guard (the review sheet refuses first): never send a bare one.
  const bareNames = annBareNames(anns);
  if (bareNames.length) { annBareNotice(bareNames); return; }
  // Compose from the SEND-SET: voiceSecs stripped where the blob is gone, so
  // the text never promises a recording the stitch will not carry.
  const sendSet = annSendSet(anns);
  if (sendSet.lost) annLostVoiceNotice(); // once per send attempt
  const text = buildAnnotationReplyText(sendSet.anns, '');
  const voiceBlobs = sendSet.anns
    .filter((a) => a.voiceSecs && annAudioBlobs.has(a.id))
    .map((a) => annAudioBlobs.get(a.id));
  let blob = null;
  if (voiceBlobs.length) {
    // Refuse BEFORE decode when the estimate is over the relay's 90 MB cap
    // (the same 90 MiB createTask enforces; annotate-core's stitch re-checks
    // the real decoded length and answers null over it). Estimated over the
    // SAME set that will be stitched — the notes on this device only.
    const totalSecs = sendSet.anns.reduce((n, a) => n + (a.voiceSecs || 0), 0);
    if (estimateWavBytes(totalSecs) > 94371840) {
      showNotice('That is over the 90 MB limit — send fewer recordings at a time.');
      return;
    }
    try {
      blob = await stitchAnnotationsToWav(voiceBlobs); // annotate-core; null over the real limit
    } catch {
      // Decode failed — honest notice, everything kept.
      showNotice('Couldn’t prepare the recordings — send as text only or try again.');
      return;
    }
    if (!blob) {
      showNotice('That is over the 90 MB limit — send fewer recordings at a time.');
      return;
    }
  }
  try {
    const body = await createTask({
      text,
      blob: blob ? blob.blob : undefined,
      audioName: blob ? 'task.wav' : undefined,
      continuesTaskId: live.latest_task_id,
      steer,
    });
    // Success only now: clear every draft in this conversation and the
    // page-memory blobs behind them, then close and refresh.
    for (const t of live.tasks || []) {
      const list = readAnnDraft(t.task_id) || [];
      if (!list.length) continue;
      for (const a of list) { annAudioBlobs.delete(a.id); annIdbDelete(a.id); }
      writeAnnDraft(t.task_id, []);
    }
    closeSheet();
    await refreshConversation();
    annConvNotice('Comments sent.');
    if (body && body.steer_outcome === 'pending') trackSteer(body.task_id);
  } catch (e) {
    // FAILURE KEEPS EVERYTHING (drafts + blobs) — annotations ARE the durability.
    if (e.status === 401) showNotice('Session expired — sign in again, then try again.');
    else showNotice('Could not send: ' + e.message);
  }
}

// A turn has something new to show once it leaves the "still working" states
// (received/transcribing/routed/running) — i.e. it reached a terminal state
// or is asking the operator a question.
function turnHasAnswer(task) {
  return isTerminal(task.state) || task.state === 'awaiting_input';
}

/** The task's NEWEST turn marker (events arrive oldest first). A re-dispatch
 *  writes a fresh marker whose membership can differ from the first one, and
 *  the newest marker is the turn that actually answered (spec D9). */
function newestTurnMarker(task) {
  const events = task.events || [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e && e.payload && typeof e.payload.turn_group === 'string') return e;
  }
  return undefined;
}

/**
 * "Redirect now" starts a NEW task with the same request text and cancels the
 * waiting one, recording started_instead_as on its task.cancelled event. Fold
 * that cancelled copy away so the message is not shown twice. The copy stays
 * when its replacement is not in the conversation (never hide the only copy).
 * Hiding a bulk-folded copy is honest ONLY because the redirect carrier's
 * request text visibly carries every folded prompt's words (the absorption —
 * routes.ts); one is load-bearing for the other.
 * Since the bulk redirect (operator ruling 2026-12-07) the server folds EVERY
 * still-unresolved prompt ABOVE the clicked one the same way, so this fold
 * removes a whole pending queue — and the ruling's order half lives here too:
 * prompts still waiting ABOVE the newest replacement render BELOW it, the way
 * prompts sent after the redirect already do.
 */
function foldStartedInstead(conv) {
  const allTasks = (conv && conv.tasks) || [];
  if (!allTasks.length) return conv;
  const ids = new Set(allTasks.map((t) => t && t.task_id));
  const foldedAs = new Set();
  const kept = allTasks.filter((t) => {
    if (!t || t.state !== 'cancelled') return true;
    const ev = (t.events || []).find((e) => e && e.kind === 'task.cancelled'
      && e.payload && e.payload.started_instead_as && ids.has(e.payload.started_instead_as));
    if (ev) foldedAs.add(ev.payload.started_instead_as);
    return !ev;
  });
  if (kept.length === allTasks.length) return conv;
  // The newest replacement is the redirect turn the older waiting prompts
  // trail (multiple carriers only when the conversation was redirected more
  // than once; the newest governs).
  const carriers = kept.filter((t) => t && foldedAs.has(t.task_id));
  let ordered = kept;
  if (carriers.length) {
    const carrier = carriers.reduce((a, b) =>
      (Date.parse(b.created_at) || 0) > (Date.parse(a.created_at) || 0) ? b : a);
    const shifted = [];
    const line = [];
    let pastCarrier = false;
    for (const t of kept) {
      if (t === carrier) {
        line.push(t, ...shifted);
        shifted.length = 0;
        pastCarrier = true;
        continue;
      }
      if (!pastCarrier && t && (isWaitingTask(t) || isPendingFollowup(t))) shifted.push(t);
      else line.push(t);
    }
    ordered = line;
  }
  const out = { ...conv, tasks: ordered };
  if (typeof conv.task_count === 'number') {
    out.task_count = Math.max(1, conv.task_count - (allTasks.length - kept.length));
  }
  return out;
}

/**
 * Covered-while-parked (2026-12-01): a message sent while a turn runs is
 * parked as a follow-up ("Send after"), never a member of that turn's batch.
 * When the running reply's --covers answers it, the engine closes it `done`
 * with a newest task.completed payload {"answered_in": <that task>,
 * "covered_while_parked": true} (CONTRACTS.md "One completion closes the
 * turn"). Returns the answered_in task id, or null. Reads only task.events —
 * a share payload may carry no `followup`.
 */
function coveredFollowupOf(task) {
  if (!task || task.state !== 'done') return null;
  const events = task.events || [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e && e.kind === 'task.completed') {
      const p = e.payload || {};
      return p.covered_while_parked === true && typeof p.answered_in === 'string' ? p.answered_in : null;
    }
  }
  return null;
}

/**
 * A covered message is not a turn of its own: it joins the turn that
 * answered it as one more request line, the way two messages answered
 * together already look. Runs AFTER groupCombinedTurns so a covered message
 * also joins a turn that is a batch anchor. A covered task whose answering
 * turn is not in the list stays exactly as it is — never hide the only copy
 * of a message. No input object is mutated.
 */
function attachCoveredFollowups(conv) {
  const allTasks = (conv && conv.tasks) || [];
  if (!allTasks.length) return conv;
  const byId = new Map();
  for (const t of allTasks) if (t && t.task_id) byId.set(t.task_id, t);
  const pairs = [];
  const dropIds = new Set();
  for (const t of allTasks) {
    const answeredIn = coveredFollowupOf(t);
    if (answeredIn && answeredIn !== t.task_id && byId.has(answeredIn)) {
      pairs.push({ task: t, answeredIn });
      dropIds.add(t.task_id);
    }
  }
  if (!dropIds.size) return conv;
  // A covering task that is itself covered away cannot carry the message:
  // keep that message in the list rather than hide it inside a dropped turn.
  for (const { task: t, answeredIn } of pairs) {
    if (dropIds.has(answeredIn)) {
      dropIds.delete(t.task_id);
    }
  }
  if (!dropIds.size) return conv;
  const additions = new Map();
  for (const { task: t, answeredIn } of pairs) {
    if (!dropIds.has(t.task_id)) continue;
    if (!additions.has(answeredIn)) additions.set(answeredIn, []);
    additions.get(answeredIn).push(t);
  }
  // Several covered tasks for one covering task go in send order
  // (created_at, then task_id).
  const bySendOrder = (a, b) => {
    const ta = Date.parse(a.created_at) || 0;
    const tb = Date.parse(b.created_at) || 0;
    if (ta !== tb) return ta - tb;
    return String(a.task_id).localeCompare(String(b.task_id));
  };
  for (const list of additions.values()) list.sort(bySendOrder);
  const requestOf = (m) => {
    const r = { ...m };
    delete r.events;
    return r;
  };
  const kept = [];
  for (const t of allTasks) {
    if (dropIds.has(t.task_id)) continue;
    const add = additions.get(t.task_id);
    if (!add || !add.length) {
      kept.push(t);
      continue;
    }
    const coveredReqs = add.map(requestOf);
    const turn_requests = Array.isArray(t.turn_requests) && t.turn_requests.length
      ? [...t.turn_requests, ...coveredReqs]
      : [requestOf(t), ...coveredReqs];
    kept.push({ ...t, turn_requests });
  }
  const out = { ...conv, tasks: kept };
  if (typeof conv.task_count === 'number') {
    out.task_count = Math.max(1, conv.task_count - (allTasks.length - kept.length));
  }
  return out;
}

/** WP-B5: group tasks that share a turn marker into one rendered turn. */
function groupCombinedTurns(conv) {
  const allTasks = conv.tasks || [];
  if (!allTasks.length) return conv;
  const hasGroup = allTasks.some((t) => t.events?.some((e) => e?.payload?.turn_group));
  if (!hasGroup) return conv;
  const groups = new Map();
  for (const task of allTasks) {
    const marker = newestTurnMarker(task);
    if (marker) {
      const g = marker.payload.turn_group;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(task);
    }
  }
  const anchorIds = new Set();
  for (const [, members] of groups) {
    if (members.length < 2) continue;
    let anchor = members.find((m) => {
      const completed = m.events?.find((e) => e.kind === 'task.completed');
      return completed && !completed.payload?.answered_in;
    });
    if (!anchor) anchor = members.reduce((a, b) => Date.parse(a.created_at) < Date.parse(b.created_at) ? a : b);
    anchorIds.add(anchor.task_id);
  }
  const newTasks = [];
  const added = new Set();
  for (const task of allTasks) {
    if (added.has(task.task_id)) continue;
    const marker = newestTurnMarker(task);
    const g = marker?.payload?.turn_group;
    const members = g ? groups.get(g) || [] : [];
    // Exclude awaiting_input members from grouping (D9)
    const liveMembers = members.filter((m) => !isWaitingTask(m) && m.state !== 'awaiting_input');
    const isInGroup = marker && liveMembers.length >= 2;
    if (!anchorIds.has(task.task_id) && !isInGroup) {
      newTasks.push(task);
      added.add(task.task_id);
      continue;
    }
    if (!marker || !isInGroup) {
      newTasks.push(task);
      added.add(task.task_id);
      continue;
    }
    const anchor = liveMembers.find((m) => {
      const completed = m.events?.find((e) => e.kind === 'task.completed');
      const ans = completed?.payload?.answered_in;
      return completed && (ans === null || ans === undefined);
    }) || liveMembers[0];
    const turnRequests = liveMembers.map((m) => {
      const t = { ...m };
      delete t.events;
      return t;
    });
    // Merge by ts, then drop a progress step that repeats the PREVIOUS kept
    // event's step (spec D9) — the members post the same step side by side;
    // a step that recurs later in the run is real progress and stays.
    const merged = [];
    for (const m of liveMembers) for (const e of m.events || []) merged.push({ ...e });
    merged.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const allEvents = [];
    for (const e of merged) {
      const prev = allEvents[allEvents.length - 1];
      const step = e.kind === 'task.progress' ? e.payload?.step : undefined;
      if (step && prev && prev.kind === 'task.progress' && prev.payload?.step === step) continue;
      allEvents.push(e);
    }
    // Turn parts (2026-11-30): a grouped turn shows the union of its members'
    // parts (one per id, publication order); no member carrying the field
    // keeps it absent (the pre-parts fallback).
    const memberParts = liveMembers.some((m) => Array.isArray(m.answer_parts))
      ? [...new Map(liveMembers.flatMap((m) => (Array.isArray(m.answer_parts) ? m.answer_parts : []))
          .filter((p) => p && typeof p.id === 'string')
          .map((p) => [p.id, p])).values()]
          .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
      : null;
    const anchorClone = {
      ...anchor,
      turn_requests: turnRequests,
      events: allEvents,
      ...(memberParts ? { answer_parts: memberParts } : {}),
    };
    newTasks.push(anchorClone);
    for (const m of liveMembers) added.add(m.task_id);
  }
  return { ...conv, tasks: newTasks };
}

function conversationTurns(conv) {
  const allTasks = conv.tasks || [];
  if (!allTasks.length) return [];
  const newestAnswered = newestAnsweredRequest(conv);

  // Phase B (UI-5): trailing WAITING messages always render in full, in send
  // order, below the work they wait for; the recap rule applies to the rest.
  let end = allTasks.length;
  // Follow-ups v2: pending follow-ups trail the work like WAITING messages —
  // never counted as turns that could fold the running one away.
  while (end > 0 && (isWaitingTask(allTasks[end - 1]) || isPendingFollowup(allTasks[end - 1]))) end -= 1;
  const tasks = allTasks.slice(0, end);
  // Frozen-at-open fold set (2026-11-09): the first render of an open records
  // which turns folded; later renders only ever fold those same turns, so a
  // turn added or answered while the page is open never moves into the bar.
  const foldHolder = conv.fold_open || null;
  const firstFoldPass = !!foldHolder && !foldHolder.ids;
  if (firstFoldPass) foldHolder.ids = [];
  const tailNodes = [];
  for (const task of allTasks.slice(end)) tailNodes.push(...renderTurnContent(task, conv, newestAnswered, { hideQuestion: !!task.system_turn }));
  if (!tasks.length) return tailNodes;

  // If there is only one turn, show it directly in full.
  if (tasks.length === 1) {
    return [...renderTurnContent(tasks[0], conv, newestAnswered, { hideQuestion: !!tasks[0].system_turn }), ...tailNodes];
  }

  // Multiple turns: SEEN earlier turns collapse into a recap bar (2026-10-18;
  // before this the fold took ALL earlier turns). The last turn is always
  // shown in full. The previous turn stays alongside it — uncollapsed — until
  // the last turn actually has an answer; collapsing it the moment a new
  // recording starts would hide the previous answer before there is anything
  // new to look at yet.
  const lastTask = tasks[tasks.length - 1];
  const keepCount = turnHasAnswer(lastTask) ? 1 : Math.min(2, tasks.length);
  const earlierTasks = tasks.slice(0, tasks.length - keepCount);
  const shownTasks = tasks.slice(tasks.length - keepCount);
  // Seen-aware fold default: the fold takes only turns OLDER than the
  // conversation's last view stamp — the same server viewed_at the one-time
  // read-mark upload posts (postConversationViewed) — and a turn newer than
  // it stays expanded in full, in send order, between the fold and the shown
  // turns. A turn is seen when its latest activity (updated_at, falling back
  // to created_at) is not after the stamp. No stamp in the payload (never
  // viewed, or a stale list row) keeps the old all-folded default. The manual
  // fold/unfold on the bar itself still overrides — this only re-seeds WHICH
  // turns start behind it.
  // Mail rule (2026-11-09): when the page supplies fold_viewed_at (the stamp
  // AS IT WAS AT OPEN, refreshConversation) that — never the live viewed_at —
  // is the boundary, so a turn answered or read while the page is open stays
  // expanded until re-open. fold_viewed_at null = never viewed = nothing seen.
  const hasOpenSnap = Object.prototype.hasOwnProperty.call(conv, 'fold_viewed_at');
  const foldStamp = hasOpenSnap ? conv.fold_viewed_at : conv.viewed_at;
  const viewStampMs = foldStamp ? Date.parse(foldStamp) : NaN;
  const foldTasks = [];
  const freshTasks = [];
  for (const task of earlierTasks) {
    let seen = !(hasOpenSnap && !foldStamp);
    if (Number.isFinite(viewStampMs)) {
      const ts = Date.parse(task.updated_at || task.created_at || '');
      seen = !(Number.isFinite(ts) && ts > viewStampMs);
    }
    // (2026-10-28) the LIVE orchestration turn's never-fold rule retired with
    // the turn class itself: a free stack waterfall run serves the operator
    // turn, which closes like any turn. The check is inline on purpose:
    // `steer-queue-ui` UQ13's eval injects exactly five names, so this slice
    // must not reference a top-level helper or the terminal-state table.
    // A turn carrying a PENDING ask never folds (2026-11-02, vi-63f56f260012):
    // a follow-up card delivered after the operator last viewed the thread
    // made the still-open form ask count as "seen" and hid it behind the
    // collapsed earlier-messages bar. An unanswered question is by definition
    // not seen — it renders expanded no matter how old its stamp is.
    const pendingAsk = (task.input_requests || []).some((r) => r && r.status === 'pending');
    if (foldHolder && !firstFoldPass && foldHolder.ids.indexOf(task.task_id) === -1) seen = false;
    if (seen && !pendingAsk) {
      foldTasks.push(task);
      if (firstFoldPass) foldHolder.ids.push(task.task_id);
    } else freshTasks.push(task);
  }

  const nodes = [];
  if (foldTasks.length) nodes.push(earlierRecapSection(foldTasks, conv, newestAnswered));
  for (const task of freshTasks) nodes.push(...renderTurnContent(task, conv, newestAnswered, { hideQuestion: !!task.system_turn }));
  for (const task of shownTasks) nodes.push(...renderTurnContent(task, conv, newestAnswered, { hideQuestion: !!task.system_turn }));
  nodes.push(...tailNodes);
  return nodes;
}

function widgetTurn(taskId, req) {
  return h('div', { class: 'turn-assistant' },
    h('p', { class: 'ask' }, 'Your assistant needs you to answer this'),
    h('p', { class: 'answer' }, req.prompt),
    renderWidgetCard(taskId, req));
}

/**
 * The footer's stop trigger — opens the confirm sheet. The confirm used
 * to swap this button's slot for a wider .act-row, which could itself
 * reach under the absolutely-centred mic (operator 2026-09-15).
 */
function stopControl(conv) {
  return h('button', {
    class: 'linkish faded icon-btn', type: 'button',
    'aria-label': 'Stop this', title: 'Stop this',
    onclick: () => openStopConfirmSheet(conv),
  }, stopIcon(16, 'currentColor'));
}

/**
 * The stop confirm sheet. Cancelling really kills a running worker, so
 * the confirm stays mandatory — as a dialog, not an inline footer morph.
 */
function openStopConfirmSheet(conv) {
  async function doStop() {
    try {
      const liveBgOnTerminal = Boolean(conv.orchestration_active) && isTerminal(conv.state);
      let body;
      if (liveBgOnTerminal) {
        // A live background run on a terminal task: kill it via the per-task cancel.
        body = await api('/tasks/' + encodeURIComponent(conv.latest_task_id) + '/cancel', { method: 'POST' });
        if (state.view === 'conversation') await refreshConversation();
        await refreshConversations(true);
        if (body && body.stop_requested === false) {
          showNotice('Marked cancelled. Nothing was running to stop.');
        }
      } else {
        // Everything else (incl. Delayed/Scheduled on a finished task): cancel
        // the whole conversation — clears armed scheduled callbacks too.
        body = await api('/conversations/' + encodeURIComponent(conv.conversation_id) + '/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (state.view === 'conversation') await refreshConversation();
        await refreshConversations(true);
        const outcomes = body && Array.isArray(body.tasks) ? body.tasks : [];
        if (outcomes.some((o) => o && o.outcome === 'refused')) {
          showNotice('Could not stop that.');
        } else if (outcomes.every((o) => !o || o.stop_requested === false)) {
          showNotice('Marked cancelled. Nothing was running to stop.');
        }
      }
    } catch (e) {
      if (e.status !== 401) showNotice('Could not stop it: ' + e.message);
    }
  }
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Stop this task', tabindex: '-1',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Stop this?')),
    h('div', { class: 'act-row' },
      h('button', {
        class: 'act act-quiet', type: 'button',
        onclick: () => { closeSheet(); doStop(); },
      }, 'Yes, stop'),
      h('button', {
        class: 'act act-quiet', type: 'button',
        onclick: closeSheet,
      }, 'Keep going')));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
}

/**
 * The redirect confirm sheet (audit §4c-1, 2026-11-13): interrupting work that
 * has been running a while is a real kill, so the pick and the send both gate
 * on this one sheet above STEER_REDIRECT_CONFIRM_MIN_MS. `ageMinutes` names
 * the age in the copy; `onRedirect` keeps the interrupt, `onLetFinish`
 * reverts to queue — what those mean at each call site lives with the caller.
 * Same scrim/sheet/sheetTrigger/armSheetKeyboard shape as openStopConfirmSheet.
 */
function openRedirectConfirmSheet(ageMinutes, onRedirect, onLetFinish) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Redirect now', tabindex: '-1',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Redirect now?')),
    h('p', { class: 'sheet-secondary' },
      'It stops the work that has been running for ' + ageMinutes + ' minutes and starts yours.'),
    h('div', { class: 'act-row' },
      h('button', {
        class: 'act act-primary', type: 'button',
        onclick: () => { closeSheet(); onRedirect(); },
      }, 'Redirect now'),
      h('button', {
        class: 'act act-quiet', type: 'button',
        onclick: () => { closeSheet(); onLetFinish(); },
      }, 'Let it finish first')));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
}

/**
 * The bulk-redirect confirm (operator wording pass 2026-12-07): "Answer
 * together now" cancels the messages waiting above and answers them in one
 * turn now — a real cancellation, so it names what it does (the §4c-1 idiom).
 * Fires only when something is actually waiting above (`count` ≥ 1; the
 * caller computes it — bulkRedirectCount). The running-turn sentence is
 * conditional on the client's knowledge (`runningKnown`, round-2 D): it is
 * claimed only when a running turn is on screen. Same scrim/sheet/
 * sheetTrigger/armSheetKeyboard shape as openRedirectConfirmSheet.
 */
function openBulkRedirectConfirmSheet(count, runningKnown, onAnswer) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Answer together now', tabindex: '-1',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Answer together now?')),
    h('p', { class: 'sheet-secondary' },
      'This answers the ' + count + ' message' + (count === 1 ? '' : 's')
      + ' waiting above together with this one, starting now.'
      + (runningKnown
        ? ' The turn currently running stops; a sibling already producing output on its own is left alone.'
        : '')),
    h('div', { class: 'act-row' },
      h('button', {
        class: 'act act-primary', type: 'button',
        onclick: () => { closeSheet(); onAnswer(); },
      }, 'Answer together'),
      h('button', {
        class: 'act act-quiet', type: 'button',
        onclick: closeSheet,
      }, 'Not now')));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
}

/**
 * The composer model picker (operator model select, 2026-11-13; TURN-SCOPED
 * per the operator ruling 2026-12-07 — the pick is "just the model for the
 * turn"; there is no conversation-default concept in the UI): a cascading
 * sheet — one level at a time (assistant → model → effort, with a
 * provider/type category level inserted for very large catalogs and a
 * lead-model subheading level inside Fusion), Auto first
 * on every real choice level. A level that would contain only that lone Auto
 * row is not a choice: selecting the assistant/model resolves it immediately.
 * Auto at level N resolves the envelope WITHOUT that level's key (Auto at
 * level 1 resolves to null); choosing an option advances to the next level.
 * The picker overlays an open composer rather than replacing it — the draft
 * and the armed one-shot pick must survive its close. Every path is HELD:
 * the pick rides the NEXT send's POST
 * /tasks `model_select` field (SPEC §2.3) and the composer clears it after
 * that send — later turns follow the previous turn as before. The ONE
 * exception is Auto at level 1 over a conversation that ALREADY carries a
 * standing default (conversation_meta.manual_select, written by an older
 * build or the API): Auto then CLEARS it through the PUT endpoint
 * (manual_select: null) so Auto really means automatic again — the endpoint
 * stays for the API; the UI never writes a PICK through it. A held pick
 * resolves locally (no failure path); only the Auto-clear PUT can fail, and
 * failure keeps the sheet open with a plain notice. The sheet is
 * deliberately SILENT about switch latency (operator decision 3). Roster
 * data: the settings cache only — a cold cache fills ONCE through the same
 * /settings/models read the settings page uses, never a second roster read.
 * Availability marks, never excludes; picker reachability is the snapshot's
 * own `selectable` flag (prompt-model-steering WP3, 2026-12-06 — a
 * manual_only worker picks, a prefs-disabled worker and every model row of
 * a catalog-less worker do not). Same scrim/sheet/sheetTrigger/
 * armSheetKeyboard shape as openStopConfirmSheet.
 *
 * opts.currentSel — the chip's current effective pick (the armed hold, else
 * the conversation's standing default), preseeded into the levels.
 */
function openModelSelectSheet(conv, opts) {
  const o = opts || {};
  const onPicked = o.onPicked || null;
  if (sheetEl) {
    if (state.composer) {
      // The composer itself uses the sheet slot as a bottom bar. The model
      // picker is a temporary choice layer OVER it, not a replacement for it:
      // remember the live bar and detach the slot without running closeSheet,
      // whose normal semantics would discard the composer's state object.
      preservedComposerEl = sheetEl;
      sheetEl = null;
    } else {
      closeSheet();
    }
  }
  sheetTrigger = document.activeElement;
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  const notice = h('p', { class: 'sheet-secondary model-select-notice', 'aria-live': 'polite', hidden: true });
  const bodyEl = h('div', { class: 'menu-rows model-select-levels' });
  const mySheet = h('div', {
    class: 'sheet model-select-sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Model for this message', tabindex: '-1',
  },
    h('div', { class: 'pill-row' },
      h('span', { class: 'pill' }, 'Model for this message'),
      h('span', { class: 'sheet-secondary' }, 'applies to the next message you send')),
    notice,
    bodyEl);
  sheetEl = mySheet;
  document.body.append(scrimEl, mySheet);
  armSheetKeyboard();
  mySheet.focus();

  const startSel = (o.currentSel && typeof o.currentSel === 'object' && o.currentSel.cli)
    ? o.currentSel
    : ((conv && conv.manual_select && typeof conv.manual_select === 'object') ? conv.manual_select : null);
  let pickedCli = (startSel && startSel.cli) ? String(startSel.cli) : null;
  let pickedModel = (startSel && startSel.model) ? String(startSel.model) : null;
  let pickedCategory = null;
  let pickedFusionGroup = null;
  let currentLevel = 1;

  // A standing default only exists when the caller handed a conversation AND
  // that conversation carries one (older build / API write).
  const hasStandingDefault = !!(conv && conv.manual_select && typeof conv.manual_select === 'object');

  async function write(envelope) {
    // The pick is HELD: it rides the NEXT send's POST /tasks `model_select`
    // field (SPEC §2.3) — never a PUT, and the conversation default is
    // never written by the UI. Local resolve: no failure path, so the
    // notice stays unused on this branch.
    if (envelope !== null || !hasStandingDefault) {
      closeSheet();
      if (onPicked) onPicked(envelope);
      return;
    }
    // Auto at level 1 over a STANDING default: clear it through the PUT
    // endpoint's ONE writer so Auto really means automatic again. This is
    // the UI's only PUT, and it writes null, never a pick. The promise is
    // also the module-level in-flight marker (pendingModelSelectClear): the
    // send path awaits it before POSTing /tasks, so a send tapped while the
    // clear is still in flight (sheet dismissed mid-PUT) can never create
    // the task under the old default (the Auto-then-send race, WP3c
    // 2026-12-07). The PUT is NOT awaited here — the sheet closes through
    // the promise's own success path, and a failure shows its plain notice
    // right here while the marker still reports the failure to the send.
    const clear = (async () => {
      try {
        const res = await api('/conversations/' + encodeURIComponent(conv.conversation_id) + '/model-select', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ manual_select: null }),
        });
        conv.manual_select = (res && res.manual_select !== undefined) ? res.manual_select : null;
        // The operator may have dismissed the picker while this clear was in
        // flight. At that point closeSheet has already restored the composer
        // into the shared sheet slot; an unguarded second close would discard
        // the draft. Only a still-open picker owns the close.
        if (sheetEl === mySheet) closeSheet();
        if (onPicked) onPicked(null);
        return null;
      } catch (e) {
        if (e && e.status === 401) return null; // the session layer owns expiry
        const text = 'Could not save that: ' + ((e && e.message) || 'try again');
        notice.textContent = text;
        notice.hidden = false;
        return text;
      }
    })();
    pendingModelSelectClear = clear;
  }

  function optionRow(labelText, secondary, onPick) {
    return h('button', { class: 'menu-row', type: 'button', onclick: onPick },
      h('span', {}, labelText, secondary ? h('span', { class: 'sheet-secondary' }, ' — ' + secondary) : null));
  }

  function autoRow(envelope) {
    return h('button', { class: 'menu-row', type: 'button', onclick: () => write(envelope) },
      h('span', {}, 'Auto'));
  }

  function pickerModels(worker) {
    return ((worker && worker.models) || []).filter((m) =>
      !(m.retired || m.enabled === false || m.selectable === false));
  }

  function hiddenModelCount(worker) {
    return ((worker && worker.models) || []).filter((m) =>
      !(m.retired) && (m.enabled === false || m.selectable === false)).length;
  }

  // Display-only grouping for very large catalogs. The server's family labels
  // are granular (Claude Opus 5.5, Gemini 4 Carbon); the picker needs the
  // provider/type level the operator scans for. Fusion is ONE such category:
  // the first/lead model named inside each Fusion combination becomes a
  // subheading inside Fusion rather than a set of competing top-level rows.
  function pickerFusionLeadForModel(m) {
    const family = String((m && m.family) || '').trim();
    if (family !== 'Fusion') return null;
    const id = String((m && m.id) || '').toLowerCase();
    const named = /^Fusion \(([^+]+?)\s*\+/i.exec(String((m && m.name) || ''));
    if (named) {
      const lead = named[1].trim().replace(/(?:\s+(?:minimal|low|medium|high|xhigh|max|thinking|fast|priority|lightning))+$/i, '');
      return lead || named[1].trim();
    }
    if (id.indexOf('fusion-claude-') === 0) return 'Claude';
    if (id.indexOf('fusion-gpt-') === 0) return 'OpenAI';
    if (id.indexOf('fusion-gemini-') === 0) return 'Google';
    return 'Other';
  }

  function pickerCategoryForModel(m) {
    const family = String((m && m.family) || '').trim();
    const id = String((m && m.id) || '').toLowerCase();
    if (family === 'Fusion') return 'Fusion';
    if (/^claude\b/i.test(family)) return 'Claude';
    if (/^gemini\b/i.test(family)) return 'Google';
    if (/^gpt\b/i.test(family)) return 'OpenAI';
    if (/^swe\b/i.test(family)) return 'SWE';
    if (/^glm\b/i.test(family)) return 'Z.ai';
    if (/^kimi\b/i.test(family)) return 'Moonshot';
    if (/^deepseek\b/i.test(family)) return 'DeepSeek';
    if (/^nemotron\b/i.test(family)) return 'NVIDIA';
    if (/^grok\b/i.test(family)) return 'xAI';
    if (family) return family;
    if (id.indexOf('claude') !== -1) return 'Claude';
    if (id.indexOf('gemini') !== -1 || id.indexOf('google/') !== -1) return 'Google';
    if (id.indexOf('gpt') !== -1 || id.indexOf('openai/') !== -1) return 'OpenAI';
    if (id.indexOf('glm') !== -1 || id.indexOf('z-ai/') !== -1) return 'Z.ai';
    if (id.indexOf('kimi') !== -1 || id.indexOf('moonshot') !== -1) return 'Moonshot';
    if (id.indexOf('deepseek') !== -1) return 'DeepSeek';
    if (id.indexOf('nemotron') !== -1 || id.indexOf('nvidia/') !== -1) return 'NVIDIA';
    if (id.indexOf('grok') !== -1 || id.indexOf('x-ai/') !== -1) return 'xAI';
    if (id.indexOf('qwen') !== -1) return 'Qwen';
    return 'Other';
  }

  function fusionLeadGroups(models) {
    const groups = [];
    const byKey = new Map();
    for (const m of models) {
      const key = pickerFusionLeadForModel(m) || 'Other';
      let g = byKey.get(key);
      if (!g) {
        g = { key, label: key, models: [] };
        byKey.set(key, g);
        groups.push(g);
      }
      g.models.push(m);
    }
    return groups;
  }

  function pickerGroups(worker, models) {
    if (!worker || models.length < 24) return null;
    const groups = [];
    const byKey = new Map();
    for (const m of models) {
      const key = pickerCategoryForModel(m);
      let g = byKey.get(key);
      if (!g) {
        g = { key, label: key, models: [], subgroups: null };
        byKey.set(key, g);
        groups.push(g);
      }
      g.models.push(m);
    }
    for (const g of groups) {
      if (g.key === 'Fusion') {
        const leads = fusionLeadGroups(g.models);
        if (leads.length > 1) g.subgroups = leads;
      }
    }
    if (groups.length > 1) return groups;
    return groups.length === 1 && groups[0].subgroups ? groups : null;
  }

  function pickedGroup(worker) {
    const groups = pickerGroups(worker, pickerModels(worker));
    if (!groups) return null;
    return groups.find((g) => g.key === pickedCategory) || groups[0];
  }

  function effortLevelFor(worker) {
    if (!pickerGroups(worker, pickerModels(worker))) return 3;
    const group = pickedGroup(worker);
    return group && group.subgroups ? 5 : 4;
  }

  function chooseModel(worker, m) {
    pickedModel = m.id;
    const efforts = (worker && Array.isArray(worker.efforts)) ? worker.efforts : [];
    if (efforts.length === 0) {
      write({ cli: pickedCli, model: pickedModel });
    } else {
      renderLevel(effortLevelFor(worker));
    }
  }

  function modelRows(worker, models) {
    const rows = [];
    for (const m of models) {
      const parts = [];
      if (m.free) parts.push('free');
      if (m.limitedUntil && Date.parse(m.limitedUntil) > Date.now()) {
        parts.push('limited' + (m.limited ? ' until ' + m.limited : ''));
      }
      rows.push(optionRow(m.name || m.id, parts.join(', '), () => chooseModel(worker, m)));
    }
    return rows;
  }

  function effortRows(worker) {
    const rows = [autoRow({ cli: pickedCli, model: pickedModel })];
    const efforts = (worker && Array.isArray(worker.efforts)) ? worker.efforts : [];
    for (const word of efforts) {
      rows.push(optionRow(String(word), '',
        () => write({ cli: pickedCli, model: pickedModel, effort: word })));
    }
    return rows;
  }

  function renderLevel(level) {
    currentLevel = level;
    if (level <= 2) {
      pickedCategory = null;
      pickedFusionGroup = null;
    } else if (level === 3) {
      pickedFusionGroup = null;
    }
    let rows = [];
    const roster = Array.isArray(state.settingsModels) ? state.settingsModels : [];
    const worker = pickedCli ? roster.find((c) => c.id === pickedCli) : null;
    if (level === 1) {
      rows.push(autoRow(null));
      for (const c of roster) {
        if (c.enabled === false || c.selectable === false) continue;
        const marked = c.statusKind && c.statusKind !== 'ready' ? c.statusText : '';
        rows.push(optionRow(plainWorkerLabel(c.id), marked, () => {
          pickedCli = c.id;
          pickedModel = null;
          pickedCategory = null;
          pickedFusionGroup = null;
          const models = pickerModels(c);
          const efforts = Array.isArray(c.efforts) ? c.efforts : [];
          // A worker with no model or effort choice has no real second level:
          // selecting it IS the pick. Requiring a tap on a lone “Auto” row made
          // catalog-less helpers (Qwen4) look selected while nothing was armed.
          if (models.length === 0 && efforts.length === 0) write({ cli: pickedCli });
          else renderLevel(2);
        }));
      }
      if (!roster.some((c) => c.enabled !== false && c.selectable !== false)) {
        rows.push(h('p', { class: 'sheet-secondary' }, 'The assistant list is not available right now.'));
      }
    } else if (level === 2) {
      rows.push(autoRow({ cli: pickedCli }));
      const hiddenCount = hiddenModelCount(worker);
      if (hiddenCount > 0) {
        rows.push(h('p', { class: 'sheet-secondary model-select-hidden-note' },
          hiddenCount + (hiddenCount === 1 ? ' model is' : ' models are') + ' switched off in Settings.'));
      }
      const models = pickerModels(worker);
      const groups = pickerGroups(worker, models);
      if (groups) {
        for (const g of groups) {
          rows.push(optionRow(g.label, g.models.length + ' models',
            () => { pickedCategory = g.key; renderLevel(3); }));
        }
      } else {
        rows.push(...modelRows(worker, models));
      }
    } else if (level === 3) {
      const models = pickerModels(worker);
      const groups = pickerGroups(worker, models);
      if (groups) {
        rows.push(autoRow({ cli: pickedCli }));
        const group = pickedGroup(worker);
        if (group && group.subgroups) {
          for (const sg of group.subgroups) {
            rows.push(optionRow(sg.label, sg.models.length + ' models',
              () => { pickedFusionGroup = sg.key; renderLevel(4); }));
          }
        } else if (group) {
          rows.push(...modelRows(worker, group.models));
        }
      } else {
        rows = effortRows(worker);
      }
    } else if (level === 4) {
      const group = pickedGroup(worker);
      if (group && group.subgroups) {
        rows.push(autoRow({ cli: pickedCli }));
        const subgroup = group.subgroups.find((g) => g.key === pickedFusionGroup) || group.subgroups[0];
        rows.push(...modelRows(worker, subgroup.models));
      } else {
        rows = effortRows(worker);
      }
    } else {
      rows = effortRows(worker);
    }
    bodyEl.replaceChildren(...rows);
  }
  renderLevel(1);

  // Refresh-if-stale: a cold cache fills once, then re-renders level 1 (a
  // level the operator already advanced past is left alone).
  if (!Array.isArray(state.settingsModels) || !state.settingsModels.length) {
    api('/settings/models').then((body) => {
      state.settingsModels = adaptSettingsSnapshot(body);
      if (sheetEl === mySheet && currentLevel === 1) renderLevel(1);
    }).catch(() => { /* the sheet already renders its not-available line */ });
  }
}

// ---------------------------------------------------------------------------
// The render-signature guard (E14, mandatory) — a cheap fingerprint of
// everything a view renders. Re-rendering only on a change keeps a 4-second
// poll from clobbering half-typed widget input, a chosen option or an open
// working block.
// ---------------------------------------------------------------------------

function conversationSignature(conv) {
  return [conv.conversation_id, conv.state, conv.status || '', conv.updated_at, conv.request_text || '', conv.task_count,
    conv.result_summary || '', conv.pending_input_count,
    conv.title || '', conv.recap || '', conv.next_action || '',
    conv.share && conv.share.active ? 'shared:' + conv.share.token : 'unshared',
    // Notes and questions (2026-11-30): the top-bar badge and the act-row
    // button read the notes summary. Added only when the server sent it, so a
    // conversation without notes keeps its exact signature.
    ...(conv.notes && typeof conv.notes.count === 'number' ? ['n' + conv.notes.count + ':' + (conv.notes.state || '')] : []),
    // The footer's stop control now follows the live-run flag (2026-10-29), so
    // it is its own signature field: a background run starting or ending
    // between polls must re-render the open conversation's footer, exactly
    // like the list row (listSignature's own orchestration_active field).
    conv.orchestration_active ? 1 : 0,
    // system_turn is rendered (it hides the request bubble and swaps the label), so
    // a backfill landing between polls must re-render — otherwise the machine
    // prompt stays on screen until the next unrelated change.
    (conv.tasks || []).map((t) => [t.task_id, t.state, t.updated_at, t.request_text || '',
      !!t.system_turn,
      // WP-L (2026-11-06): the trigger summary is rendered in the request
      // area, so a producer attaching one between polls must re-render.
      t.trigger || '',
      (t.events || []).length,
      (t.input_requests || []).map((r) => r.request_id + ':' + r.status).join(','),
      // Glance lines (2026-11-10): the server hides the Glance task from tasks[],
      // so an arriving line changes nothing else this signature reads. Added
      // only when present: legacy conversations keep their exact signature.
      ...(Array.isArray(t.glance_lines) && t.glance_lines.length > 0 && glanceLinesOf(t).length > 0
        ? ['g' + glanceLinesOf(t).length + '@' + glanceLinesOf(t).map((l) => String(l.at || '')).sort().pop()]
        : []),
      // Turn parts (2026-11-30): a part landing or revising re-renders. Only
      // when present: a turn without parts keeps its exact signature.
      ...(Array.isArray(t.answer_parts) && t.answer_parts.length > 0
        ? ['p' + t.answer_parts.map((p) => String(p && p.id) + ':' + String(p && p.rev) + ':'
            + (p && p.after_final ? 1 : 0) + (p && p.folded ? 1 : 0)).join(',')]
        : []),
    ].join('~')).join(';')].join('|');
}
function listSignature(conversations) {
  const minute = Math.floor(Date.now() / 60000);
  return minute + '|' + conversations.map((c) => [c.conversation_id, c.state, c.updated_at,
    c.request_text || '', c.latest_request_text || '', c.task_count,
    c.pending_input_count, c.result_summary || '',
    c.title || '', c.recap || '', c.next_action || '',
    c.status || '', c.band || '', c.failed_unresolved || 0, c.queued_count || 0,
    // Async-work visibility (2026-10-28, reattached): the row's background-
    // work chip is computed at the server layer from the async-work registry,
    // so the flag is its own signature field — a run starting or ending
    // between polls must re-render the row.
    c.orchestration_active ? 1 : 0,
    // Pinned conversations (2026-11-30): a pin or unpin from any device moves
    // the row into or out of the Pinned group, so the stamp is its own field.
    c.pinned_at || '',
    // A mid-run progress event (planning -> building) does not bump the
    // task's updated_at (ledger.ts appendEvent), so latest_step must be its
    // own signature field or a phase change would never re-render the row.
    c.latest_step || ''].join('~')).join(';');
}

// ---------------------------------------------------------------------------
// The collapsed working block (E15) — the operator brief's "collapsed
// thinking": the plumbing is not deleted, it is one tap away.
// ---------------------------------------------------------------------------

/**
 * Plain-language mask for operator-displayed step/reason text (2026-11-03,
 * operator feedback tt-4dad9532115a): already-stored lines can still carry
 * internal ids (vi-/tt-/cr- hex), backlog codes (AI-\d+), work-package labels
 * (standalone "WP 1") — the producer half of the fix (brief 01) stops NEW
 * leaks; this masks the stragglers at display time. Display ONLY: payloads,
 * fold keys and the machine worker_switch/sub_worker fields never pass
 * through here. Tokens are dropped and whitespace runs collapse; the rest of
 * the sentence survives verbatim.
 */
function plainWorkText(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    .replace(/\b(?:vi|tt|cr)-[0-9a-f]+\b/gi, ' ')
    .replace(/\bt-\d+\b/gi, ' ')
    .replace(/\bAI-\d+\b/gi, ' ')
    .replace(/\bWP\s*\d+\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?)])/g, '$1')
    .trim();
}

/**
 * The real telemetry text for one work-log line. Worker scripts write the
 * human-readable text into payload.step (task.progress) or payload.reason
 * (task.failed / task.routed / task.rerouted) — `summary` is always null for
 * these, so falling back on EVENT_FALLBACK alone rendered nothing but the
 * bare per-kind label for every one of them. Returns { text, meta }: `meta`
 * is an optional second, clamped line (task.routed/rerouted's long
 * model-phrased reason) or null. All displayed step/reason text goes through
 * plainWorkText (brief 02, 2026-11-03); the 'started' sentinel keeps its
 * 'Started' mapping.
 */
function workLineText(ev) {
  const kind = ev && ev.kind;
  const label = EVENT_FALLBACK[kind] || 'Event';
  const payload = ev && ev.payload && typeof ev.payload === 'object' ? ev.payload : null;
  const summary = ev && ev.summary;

  if (kind === 'task.progress') {
    const step = payload ? payload.step : undefined;
    if (typeof step === 'string' && step) {
      // Identity lives in the hop/sub HEADINGS (2026-11-09, operator
      // directive): the start line is a plain "Started" and a helper-switch
      // line keeps the producer's plain text — the heading that follows names
      // the helper, model and effort. No named tail here any more.
      if (step === 'started') return { text: 'Started', meta: null };
      return { text: plainWorkText(step), meta: null };
    }
    if (typeof summary === 'string' && summary) return { text: plainWorkText(summary), meta: null };
    return { text: label, meta: null };
  }

  if (kind === 'task.failed') {
    const reason = payload ? payload.reason : undefined;
    if (typeof reason === 'string' && reason) return { text: plainWorkText(reason), meta: null };
    if (typeof summary === 'string' && summary) return { text: plainWorkText(summary), meta: null };
    return { text: label, meta: null };
  }

  if (kind === 'task.routed' || kind === 'task.rerouted') {
    const reason = payload ? payload.reason : undefined;
    return { text: label, meta: typeof reason === 'string' && reason ? plainWorkText(reason) : null };
  }

  return { text: plainWorkText((typeof summary === 'string' && summary) || label), meta: null };
}

function workLineMeta(taskId, idx, meta) {
  const key = taskId + ':' + idx;
  const isOpen = state.expandedSteps.has(key);
  const metaSpan = h('span', { class: isOpen ? 'meta' : 'meta clamp1' }, meta);
  const btn = h('button', {
    class: 'work-line-meta-toggle', type: 'button',
    'aria-expanded': isOpen ? 'true' : 'false',
    'aria-label': (isOpen ? 'Collapse' : 'Expand') + ' step detail',
    onclick: () => {
      const nowOpen = workLineMetaToggle(taskId, idx, metaSpan, btn);
    },
  }, metaSpan);
  return btn;
}

/** Shared fold-key toggle body for workLineMeta + progressStepMeta: flips the
 *  key in state.expandedSteps and re-derives the span class + button state.
 *  Returns the new open state so callers can keep any label text in sync. */
function workLineMetaToggle(taskId, idx, span, btn) {
  const key = taskId + ':' + idx;
  const nowOpen = !state.expandedSteps.has(key);
  if (nowOpen) state.expandedSteps.add(key); else state.expandedSteps.delete(key);
  if (btn) btn.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
  if (span) span.className = nowOpen ? 'meta' : 'meta clamp1';
  return nowOpen;
}

/** Long task.progress step text (2026-10-18, operator request — steps now
 *  carry the FULL plain-language update): clamp to one line, tap to expand.
 *  Mirrors workLineMeta; the fold key carries a `p` prefix so a step and its
 *  event's meta line can never share a key. Short steps (≤80 chars) never
 *  reach this helper — workBlock renders those byte-identical to before. */
function progressStepMeta(taskId, idx, step) {
  const key = taskId + ':p' + idx;
  const isOpen = state.expandedSteps.has(key);
  const stepSpan = h('span', { class: isOpen ? 'meta' : 'meta clamp1' }, step);
  const btn = h('button', {
    class: 'work-line-meta-toggle', type: 'button',
    'aria-expanded': isOpen ? 'true' : 'false',
    'aria-label': (isOpen ? 'Collapse' : 'Expand') + ' step detail',
    onclick: () => {
      const nowOpen = workLineMetaToggle(taskId, 'p' + idx, stepSpan, btn);
    },
  }, stepSpan);
  return btn;
}

/**
 * WP-8b (2026-09-22): the work-log ask/answer fold-in renders compact CARDS,
 * not inline 'asked — …' dumps — a multi-sentence prompt was becoming a
 * paragraph blob indistinguishable from log noise. Both cards sit ~90% wide
 * under their step line, hairline-bordered, quieter than the live ask widget.
 */

/** The plain-language label per input kind — one per kind, no technical
 *  terms. oauth reads 'asks for a code' because that kind is the
 *  device-code sign-in card (its own widget says 'Enter this code'). */
const ASK_KIND_LABEL = {
  secret: 'needs a private answer',
  text: 'asks a question',
  choice: 'asks you to choose',
  oauth: 'asks for a code',
  file: 'asks for a file',
  confirm: 'asks you to confirm',
  form: 'asks you to fill in a form',
};

function askKindLabel(kind) {
  return Object.prototype.hasOwnProperty.call(ASK_KIND_LABEL, kind) ? ASK_KIND_LABEL[kind] : 'asks a question';
}

/** An input_needed fold-in: question chip + kind label + the prompt clamped
 *  to ~2 lines with a Show more toggle, plus option chips for choice asks. */
function askCard(req) {
  const prompt = String(req && req.prompt || '').trim() || 'It needs something from you';
  const key = 'ask:' + (req && req.request_id || '');
  const isOpen = state.expandedSteps.has(key);
  const promptEl = h('p', { class: isOpen ? 'ask-prompt' : 'ask-prompt clamp2' }, prompt);
  const params = parseParams(req);
  const options = Array.isArray(params.options) ? params.options : [];
  const expandBtn = h('button', {
    class: 'ask-expand', type: 'button',
    'aria-expanded': isOpen ? 'true' : 'false',
    'aria-label': (isOpen ? 'Show less' : 'Show more') + ' of the question',
    onclick: () => {
      const nowOpen = !state.expandedSteps.has(key);
      if (nowOpen) state.expandedSteps.add(key); else state.expandedSteps.delete(key);
      promptEl.className = nowOpen ? 'ask-prompt' : 'ask-prompt clamp2';
      expandBtn.textContent = nowOpen ? 'Show less' : 'Show more';
      expandBtn.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
      expandBtn.setAttribute('aria-label', (nowOpen ? 'Show less' : 'Show more') + ' of the question');
    },
  }, isOpen ? 'Show less' : 'Show more');
  return h('div', { class: 'work-sub ask-card' },
    h('span', { class: 'ask-chip' }, askKindLabel(req && req.kind)),
    promptEl,
    expandBtn,
    options.length
      ? h('div', { class: 'ask-options' },
          options.map((opt) => {
            const label = opt && typeof opt === 'object' ? opt.label : opt;
            return h('span', { class: 'ask-option' }, String(label == null ? '' : label));
          }))
      : null);
}

/** Kinds whose stored answer text may render — mirrors the server's
 *  ANSWER_TEXT_KINDS (routes.ts). Everything else was masked server-side to
 *  the literal 'answered' and reads 'You answered (kept private)'. */
const ANSWER_DISPLAY_KINDS = ['text', 'choice', 'confirm'];

function answerCard(req) {
  const kind = req && req.kind;
  const text = req && typeof req.answer_text === 'string' ? req.answer_text : '';
  const displayable =
    ANSWER_DISPLAY_KINDS.includes(kind) && req && req.status === 'answered' && text !== '' && text !== 'answered';
  if (!displayable) {
    return h('div', { class: 'work-sub answer-card' },
      h('span', { class: 'ask-chip' }, 'You answered (kept private)'));
  }
  return h('div', { class: 'work-sub answer-card' },
    h('span', { class: 'ask-chip' }, 'You answered'),
    h('blockquote', { class: 'answer-quote' }, text));
}

/** Plain-language sanitizer for Glance answers (2026-11-03 brief) — the JS
 *  twin of pa glance.ts toPlainGlanceText: strips markdown markers, masks
 *  internal ids (vi-/tt-/cr- hex, t-/AI-), drops "As of … UTC" clauses, the
 *  "Based on:" basis footer and the Reply-check line, collapses whitespace.
 *  Old answers already stored in side sessions / ledger rows stay clean at
 *  render time. Never re-truncates — stored mid-word cuts are left as-is. */
function plainGlanceText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/(^|\n)#{1,6}\s+/g, '$1')
    .replace(/([—:;.])\s*#{1,6}\s+/g, '$1 ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    // An orphan (unclosed) `**` — a stored answer truncated mid-marker — is not
    // reachable by the pair regex; strip the residue too (byte-twin with the
    // pa glance.ts toPlainGlanceText TS twin; wave recheck F3, 2026-11-05).
    .replace(/\*\*/g, '')
    .replace(/\b_([^_]+)_\b/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\n|[,.;:—])\s*[•*+-]\s+/g, '$1 ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s*[\[(]\s*(?:vi-|tt-|cr-)[0-9a-f]{6,}\s*[\])]/g, '')
    .replace(/\b(?:vi-|tt-|cr-)[0-9a-f]{6,}\b:?/g, '')
    .replace(/\bt-\d+\b/g, '')
    .replace(/\bAI-\d+\b/gi, '')
    .replace(/\b(?:task\.progress|task\.completed|task\.failed|task\.routed|input_request|async-work)\s*\S*/gi, '')
    .replace(/(^|\n|[,.;:—])\s*[•*+-]\s*:\s*/g, '$1 ')
    .replace(/\(as of[^)\n]*\)/gi, '')
    .replace(/As of[^.\n]*UTC\.?/gi, '')
    .replace(/Based on:[^\n]*/gi, '')
    .replace(/Reply\s+["'“”`]?check["'“”`]?\s+to run this for real\.?/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,;!?])/g, '$1')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .trim();
}

/** A part's one-line text (2026-12-06 turn-timing F2): the ask's question on
 *  an Ask part, else the title or the text — plain, collapsed, clamped to
 *  70 chars at a word boundary. ONE derivation shared by turnPartMarker and
 *  timingSheetRows, so the work-log marker and the timeline sheet can never
 *  drift apart. */
function partRowText(part) {
  const raw = part && part.origin === 'ask' ? String(part.question || '') : String(part.title || part.text || '');
  const plain = plainGlanceText(raw).replace(/\s+/g, ' ').trim();
  return plain.length > 70 ? plain.slice(0, 70).replace(/\s+\S*$/, '') + '…' : plain;
}

/** "You asked: <question>" - the question a Glance answer replied to, in the
 *  operator's own words, cut at a word boundary (never mid-word) when long.
 *  Plain language: no ids. Same wording rule as the answer's own turn, whose
 *  said-line is the full question text (turnRequestLabel). */
function glanceCutQuestion(q) {
  const plain = plainGlanceText(String(q || '')).replace(/\s+/g, ' ').trim();
  const max = 110;
  let shown = plain;
  if (plain.length > max) {
    const cut = plain.slice(0, max);
    const sp = cut.lastIndexOf(' ');
    shown = (sp > 0 ? cut.slice(0, sp) : cut) + '\u2026';
  }
  return { shown, full: plain, cut: shown !== plain };
}

function glanceAskedLabel(q) {
  return 'You asked: ' + glanceCutQuestion(q).shown;
}

/** A Glance status check and its answer as ONE work-log line (operator
 *  decision 2026-11-10): the question is the line text, the answer the
 *  clamped tap-to-expand detail long steps already use. The fold key
 *  `<turn id>:g<glance task id>` never collides with an event index. */
function glanceAnswerText(answer) {
  const plain = plainGlanceText(String(answer || '')).replace(/\s*\n+\s*/g, ' ').trim();
  return plain || 'No answer recorded.';
}

function glanceLineNode(turnTaskId, line, idx) {
  const at = line && typeof line.at === 'string' ? line.at : '';
  return h('div', { class: 'work-line glance-line' },
    h('div', { class: 'work-line-head' },
      h('span', { class: 'work-line-text' },
        glanceAskedLabel(line && line.question),
        workLineMeta(turnTaskId, 'g' + String((line && line.task_id) || 'i' + (idx || 0)), glanceAnswerText(line && line.answer))),
      h('span', { class: 'work-line-time', title: at }, at ? relativeTime(at) : '')));
}

/** A turn's glance_lines (server contract ST-4) with a usable question, in
 *  the server's order; [] when the field is absent (an older server). */
function glanceLinesOf(task) {
  const lines = task && Array.isArray(task.glance_lines) ? task.glance_lines : [];
  return lines.filter((l) => l && typeof l.question === 'string' && l.question.trim() !== ''
    && typeof l.answer === 'string' && l.answer.trim() !== '');
}

/** OPERATOR DECISION PENDING (2026-11-10, Q6/U3) — the ONE switch: a turn whose
 *  work log holds a Glance line the operator has not seen (answered after this
 *  page's viewed_at snapshot, state.foldOpenViewedAt) opens its log once, so a
 *  status check never vanishes into a collapsed log. false = logs stay
 *  collapsed until tapped. */
const GLANCE_AUTO_OPEN_UNSEEN = true;

// --- Run heartbeat line (2026-12-04) -----------------------------------------
// One "Last heartbeat · 40s ago" line under a running turn's work block. It
// updates in place: a heartbeat changes no render signature, so the newest
// stamps are kept in a map and painted onto the existing line.

const HEARTBEAT_STALE_MS = 5 * 60 * 1000;
const HEARTBEAT_PAINT_MS = 15000;
const heartbeatSeen = new Map(); // task_id -> newest proof-of-life, epoch ms
let heartbeatTicker = null;

/** The old engine heartbeat rows (exact prefix) — hidden, never deleted. */
function isLegacyHeartbeat(e) {
  return !!e && e.kind === 'task.progress' && !!e.payload && typeof e.payload.step === 'string'
    && e.payload.step.startsWith('Still working \u2014 ');
}

/** max(last_heartbeat_at, newest event ts) in epoch ms; 0 when neither parses. */
function heartbeatMs(task) {
  const stamps = [task.last_heartbeat_at, ...(task.turn_requests || []).map((m) => m.last_heartbeat_at),
    ...(task.events || []).map((e) => e && e.ts)];
  return stamps.reduce((max, s) => Math.max(max, Date.parse(s) || 0), 0);
}

function heartbeatText(ms, now) {
  const age = Math.max(0, now - ms);
  const secs = Math.floor(age / 1000);
  const mins = Math.floor(secs / 60);
  const ago = secs < 60 ? secs + 's' : mins < 60 ? mins + ' min' : Math.floor(mins / 60) + 'h';
  const stale = age > HEARTBEAT_STALE_MS;
  return { stale, text: 'Last heartbeat \u00b7 ' + ago + ' ago' + (stale ? ' \u2014 no signal' : '') };
}

/** Remember the stamps of a freshly fetched conversation. */
function noteHeartbeats(conv) {
  for (const t of (conv && conv.tasks) || []) {
    const ms = heartbeatMs(t);
    if (ms > (heartbeatSeen.get(t.task_id) || 0)) heartbeatSeen.set(t.task_id, ms);
  }
}

/** Repaint every line on screen; stops the ticker once none is left. */
function paintHeartbeats() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const lines = document.querySelectorAll('.run-heartbeat');
  for (const el of lines) {
    const ids = String(el.getAttribute('data-hb-ids') || '').split(' ');
    const ms = ids.reduce((max, id) => Math.max(max, heartbeatSeen.get(id) || 0), Number(el.getAttribute('data-hb-ms')) || 0);
    const { stale, text } = heartbeatText(ms, Date.now());
    el.classList.toggle('run-heartbeat-stale', stale);
    el.querySelector('.run-heartbeat-text').textContent = text;
  }
  if (lines.length === 0 && heartbeatTicker !== null) {
    clearInterval(heartbeatTicker);
    heartbeatTicker = null;
  }
}

/** The line itself, or null unless the turn is running. */
function runHeartbeatLine(task) {
  if (task.state !== 'running') return null;
  const ms = heartbeatMs(task);
  if (!ms) return null;
  if (heartbeatTicker === null) {
    heartbeatTicker = setInterval(paintHeartbeats, HEARTBEAT_PAINT_MS);
    if (heartbeatTicker && typeof heartbeatTicker.unref === 'function') heartbeatTicker.unref();
  }
  const ids = (task.turn_requests || [task]).map((m) => m.task_id);
  const { stale, text } = heartbeatText(ms, Date.now());
  return h('div', {
    class: stale ? 'run-heartbeat run-heartbeat-stale' : 'run-heartbeat',
    'data-hb-ids': ids.join(' '), 'data-hb-ms': String(ms),
  }, h('span', { class: 'run-heartbeat-dot', 'aria-hidden': 'true' }),
    h('span', { class: 'run-heartbeat-text' }, text));
}

function workBlock(task, conv) {
  // Phase B: a WAITING message has done no work — its waitingActions row
  // speaks for it (the marker lines show once it has landed).
  if (isWaitingTask(task)) return null;
  // Old engine heartbeat rows never render (workBlock is sliced by tests, hence typeof).
  if (typeof isLegacyHeartbeat === 'function' && (task.events || []).some(isLegacyHeartbeat)) {
    task = { ...task, events: task.events.filter((e) => !isLegacyHeartbeat(e)) };
  }
  const events = task.events || [];
  if (events.length === 0) return null;
  // Glance lines (2026-11-10) sit after the newest event at or before their
  // time; events keep their own indexes, so fold keys never move; -1 = before
  // every event. Lines never count as updates and never open a hop or run.
  const glanceAfter = new Map();
  const glanceLines = Array.isArray(task.glance_lines)
    ? task.glance_lines.filter((l) => l && typeof l.question === 'string' && l.question.trim() !== ''
      && typeof l.answer === 'string' && l.answer.trim() !== '')
    : [];
  const placeAt = (atIso, node) => {
    const atMs = Date.parse(atIso);
    let after = Number.isNaN(atMs) ? events.length - 1 : -1;
    if (!Number.isNaN(atMs)) {
      events.forEach((ev, i) => { const t = Date.parse(ev && ev.ts); if (!Number.isNaN(t) && t <= atMs) after = i; });
    }
    const list = glanceAfter.get(after) || [];
    list.push(node);
    glanceAfter.set(after, list);
  };
  // Turn parts (2026-11-30): with answer_parts present, an Ask answered as a
  // part is marked by its part (below), an acknowledgement is one "Seen" line
  // and a status answer is an ordinary glance line.
  const partsMode = Array.isArray(task.answer_parts);
  const partAskIds = new Set(partsMode
    ? task.answer_parts.filter((p) => p && p.origin === 'ask' && typeof p.ask_task_id === 'string').map((p) => p.ask_task_id)
    : []);
  for (const [gi, line] of glanceLines.entries()) {
    if (partsMode && line.followup) {
      if (partAskIds.has(line.task_id)) continue;
      placeAt(line.at, line.followup.answer && line.followup.answer.ack ? followupAckLine(line) : glanceLineNode(task.task_id, line, gi));
      continue;
    }
    // Follow-ups v2: an Ask is a marker here; its answer sits under the
    // question. A plain acknowledgement ("thanks") asked nothing: no marker.
    if (line.followup && line.followup.answer && line.followup.answer.ack) continue;
    placeAt(line.at, line.followup ? followupAskMarker(task.task_id, line) : glanceLineNode(task.task_id, line, gi));
  }
  if (partsMode) {
    for (const part of task.answer_parts) {
      if (part && typeof part.id === 'string' && typeof part.at === 'string'
        && typeof part.text === 'string' && part.text.trim() !== '') placeAt(part.at, turnPartMarker(part));
    }
  }
  // Follow-ups v2: the moment a redirect stopped this turn.
  for (const mark of Array.isArray(task.redirect_marks) ? task.redirect_marks : []) {
    if (mark && typeof mark.at === 'string') placeAt(mark.at, followupRedirectMarker(mark));
  }
  const glanceAt = (idx) => glanceAfter.get(idx) || [];
  // Q6 (separable, one switch): auto-open the log once for a line the operator
  // has not seen. With a viewed_at snapshot: answered after it. Without one
  // (a running first turn): a line that was not already there when this page
  // first rendered the turn — page loads never re-open on existing lines.
  if (Array.isArray(task.glance_lines)) {
    let base = state.glanceBaseline.get(task.task_id);
    const firstRender = !base;
    if (firstRender) {
      base = new Set(glanceLines.map((l, gi) => String(l.task_id || 'i' + gi)));
      state.glanceBaseline.set(task.task_id, base);
    }
    if (glanceLines.length > 0 && GLANCE_AUTO_OPEN_UNSEEN) {
      const seenBeforeMs = state.foldOpenViewedAt ? Date.parse(state.foldOpenViewedAt) : NaN;
      for (const [gi, line] of glanceLines.entries()) {
        if (partsMode && line.followup && (partAskIds.has(line.task_id) || (line.followup.answer && line.followup.answer.ack))) continue;
        const id = String(line.task_id || 'i' + gi);
        if (state.glanceAutoOpened.has(id)) continue;
        const atMs = Date.parse(line.at);
        const unseen = Number.isNaN(seenBeforeMs) ? !base.has(id) : (!Number.isNaN(atMs) && atMs > seenBeforeMs);
        if (unseen) {
          state.glanceAutoOpened.add(id);
          state.expanded.add(task.task_id);
        }
      }
    }
  }
  // WP-5: live_input echoes render as work lines but never count as updates.
  // Turn timing (2026-12-06): the filter is the shared isWorkProgressEvent
  // predicate — one definition for the update count and the timing readout.
  const progress = events.filter(isWorkProgressEvent);
  // Span: a finished task measures its own work; a live one counts up.
  const startIso = progress.length ? progress[0].ts : task.created_at;
  const endMs = isTerminal(task.state) ? Date.parse(task.updated_at) : Date.now();
  const startMs = Date.parse(startIso);
  const span = Number.isNaN(startMs) || Number.isNaN(endMs) ? 0 : Math.max(0, endMs - startMs);
  let label = progress.length
    ? 'Worked for ' + duration(span) + ' · ' + progress.length + (progress.length === 1 ? ' update' : ' updates')
    : 'Worked for ' + duration(span);
  if (task.turn_requests && task.turn_requests.length >= 2) {
    label += ' · ' + task.turn_requests.length + ' messages together';
  }

  const open = state.expanded.has(task.task_id);
  const isLive = !isTerminal(task.state);
  // Batched provenance (WP-T4): the bare worker combination opens the
  // EXPANDED log — collapsed rendering is untouched, and an all-NULL task
  // prepends nothing (legacy rows byte-identical).
  const provText = workProvenanceText(task);
  // WP-5: asks fold into the step stream as work-sub children (WP-8b: as
  // compact ask/answer cards), and snap-carrying events get a work-snap
  // thumbnail row.
  const reqs = new Map(((task.input_requests) || []).map((r) => [r.request_id, r]));
  const snapIds = new Set(task.snap_event_ids || []);
  const autoSnaps = recentSnapTaskIds(conv);
  // ONE start line (2026-11-03): the first bare 'started' event opens the
  // log; every later bare start (one per hop) is a display-only skip — the
  // event stream itself is untouched, so taskWorkerHops keeps its view.
  const firstStart = events.find((e) => e && e.kind === 'task.progress'
    && e.payload && typeof e.payload === 'object' && e.payload.step === 'started') || null;
  const renderWorkLine = (ev, idx) => {
    // Turn parts: a worker part's event is never its own line (its marker is, when answer_parts is present; its text is stripped server-side).
    if (ev && ev.kind === 'task.result_ready' && ev.payload && typeof ev.payload === 'object'
      && ev.payload.part && typeof ev.payload.part === 'object') return null;
    if (ev && ev.kind === 'task.progress' && ev.payload
      && typeof ev.payload === 'object' && ev.payload.step === 'started' && ev !== firstStart) return null;
    const { text, meta } = workLineText(ev);
    const kids = [];
    const rid = ev && ev.payload && typeof ev.payload === 'object' ? ev.payload.request_id : null;
    const req = typeof rid === 'string' ? reqs.get(rid) : null;
    if (ev && ev.kind === 'task.input_needed' && req) {
      kids.push(askCard(req));
    }
    if (ev && ev.kind === 'task.input_received' && req) {
      kids.push(answerCard(req));
    }
    if (ev && snapIds.has(ev.event_id)) {
      if (autoSnaps.has(task.task_id)) {
        const img = h('img', { class: 'work-snap', alt: 'Screen at that step' });
        attachSnap(img, task.task_id, ev.event_id);
        kids.push(h('div', { class: 'work-sub' }, h('button', {
          class: 'work-snap-btn', type: 'button',
          onclick: () => { if (img.src) openImageOverlay(img.src, 'Step screenshot'); },
        }, img)));
      } else {
        kids.push(h('div', { class: 'work-sub' }, snapOnDemand(task.task_id, ev.event_id)));
      }
    }
    // Long task.progress steps clamp to one line and expand on tap (2026-10-18
    // operator request — steps now carry the full plain-language update);
    // ≤80 chars renders byte-identical to the plain-text form. The clamped
    // text goes through the same plain-language mask as workLineText.
    const stepShown = ev && ev.kind === 'task.progress'
      && ev.payload && typeof ev.payload.step === 'string' && ev.payload.step
      ? plainWorkText(ev.payload.step)
      : null;
    const longStep = stepShown && stepShown.length > 80 ? stepShown : null;
    return h('div', { class: 'work-line' },
      h('div', { class: 'work-line-head' },
        h('span', { class: 'work-line-text' },
          longStep ? progressStepMeta(task.task_id, idx, longStep) : text,
          meta ? workLineMeta(task.task_id, idx, meta) : null),
        h('span', { class: 'work-line-time', title: (ev && ev.ts) || '' }, relativeTime(ev && ev.ts))),
      ...kids);
  };
  // Failover worker attribution (2026-10-30): once any event names its worker,
  // the log heads each hop instead of the one task-level line. A free stack
  // run's lines nest under their own subheading in either mode (D13). A task
  // with no attributed and no free stack event renders exactly as before.
  const hops = taskWorkerHops(task);
  // Explicit hop headings (2026-11-09): workHopHeading needs the PREVIOUS hop's
  // identity to decide between "Took over — …" and the plain fallback (plus its
  // label suffix) — annotate here (display only; taskWorkerHops stays untouched).
  for (let hi = 1; hi < hops.length; hi++) hops[hi].prevCli = hops[hi - 1].w.cli;
  const hopMode = hops.length > 0;
  const laneMode = events.some((ev) => workEventSubWorker(ev) !== null);
  const log = h('div', { class: 'work-log', hidden: !open },
    !hopMode && provText ? h('div', { class: 'work-line work-provenance faded' },
      h('span', { class: 'meta' }, provText)) : null,
    glanceAt(-1),
    hopMode || laneMode ? workHopLines(task, hops, renderWorkLine, glanceAt) : events.map((ev, idx) => [renderWorkLine(ev, idx), ...glanceAt(idx)]));
  const toggle = h('button', {
    class: isLive ? 'work work-live' : 'work', type: 'button', 'aria-expanded': open ? 'true' : 'false',
    onclick: () => {
      const nowOpen = !state.expanded.has(task.task_id);
      if (nowOpen) state.expanded.add(task.task_id); else state.expanded.delete(task.task_id);
      toggle.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
      log.hidden = !nowOpen;
    },
  }, isLive ? h('span', { class: 'live-dot', 'aria-hidden': 'true' }) : null,
     chevron(12, 'currentColor', 'M9 6l6 6-6 6', 'work-chevron tone-faint'), h('span', { class: 'meta' }, label));
  return h('div', null, toggle, log, typeof runHeartbeatLine === 'function' ? runHeartbeatLine(task) : null);
}

// ---------------------------------------------------------------------------
// Widget renderer (E16) — switches ONLY on the seven kinds. Behaviour is
// semantically unchanged from before the redesign; only markup and classes
// change.
// ---------------------------------------------------------------------------

function parseParams(req) {
  if (!req) return {};
  if (req.params && typeof req.params === 'object') return req.params;
  if (typeof req.params_json === 'string' && req.params_json) {
    try { return JSON.parse(req.params_json) || {}; } catch { return {}; }
  }
  return {};
}

function invalidWidgetCard(kind) {
  // vi-7790f35108f8: an unknown kind almost always means this page runs a
  // shell older than the request (a new widget kind shipped). Offer the
  // one-tap update instead of a dead end.
  return h('div', { class: 'widget' },
    h('p', { class: 'answer' }, 'This input request uses a type' +
      (kind ? ' ("' + String(kind) + '")' : '') +
      ' this app version can’t show yet — the app is likely out of date.'),
    h('div', { class: 'act-row' },
      h('button', {
        class: 'act act-primary', type: 'button',
        onclick: () => { updateAndReload(); },
      }, 'Refresh the app')));
}

function widgetError(card, message) {
  const existing = card.querySelector('.widget-error-line');
  if (existing) existing.remove();
  card.append(h('p', { class: 'meta widget-error-line' }, message));
}

async function submitAnswer(taskId, req, body) {
  return api('/tasks/' + encodeURIComponent(taskId) +
    '/inputs/' + encodeURIComponent(req.request_id), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function markAnswered(card, req) {
  card.replaceChildren(h('p', { class: 'meta' }, 'Answered ' + clockTime(new Date().toISOString())));
  refreshConversation().then(scrollFollowUpIntoView).catch(() => {});
}

/**
 * THE ONE sign-in link resolver (sign-in card wave, 2026-09-28). The pending
 * card, the expired card and the cancelled card all render the same control
 * and hand it here — there is exactly ONE fetch for a sign-in link in this
 * file, and it runs when the operator taps, not when the card renders.
 *
 * The URL is never read from what the card was rendered with. A provider's
 * link lives about a minute; a card lives up to a quarter of an hour, so a
 * link captured at render time is dead by the time the operator taps it — and
 * the card had no way back from that (2026-09-28: every live sign-in card
 * offered a dead link or no link at all). The server resolves the live run at
 * tap time, so a stale card cannot strand the operator.
 *
 * `container` is whatever the error line is appended to (widgetError's
 * contract: querySelector + append); `slot` holds the button and its inline
 * status line. The button is always re-enabled afterwards unless the card
 * left its pending state (a starting sign-in replaces it outright).
 */
async function resolveSignInLink(container, slot, button, requestId) {
  const status = h('p', { class: 'meta signin-link-status' }, 'Getting a fresh link…');
  button.disabled = true;
  slot.replaceChildren(button, status);
  const restore = () => {
    button.disabled = false;
    slot.replaceChildren(button);
  };
  let body;
  try {
    body = await api('/auth-requests/' + encodeURIComponent(requestId) + '/refresh-link', { method: 'POST' });
  } catch (e) {
    restore();
    // 401 already sent the operator to the login screen inside api().
    if (e && e.status !== 401) {
      widgetError(container, e && e.status === 0
        ? 'Could not reach the server — check your connection and try again.'
        : 'That sign-in is not available right now — try again in a moment.');
    }
    return;
  }
  if (body && body.status === 'refreshed' && typeof body.url === 'string' && body.url.startsWith('https://')) {
    restore();
    // Same call the old anchor made. A blocked popup falls back to this tab
    // rather than stranding the operator on a dead card.
    const opened = window.open(body.url, '_blank', 'noopener');
    if (!opened) location.assign(body.url);
    return;
  }
  if (body && body.status === 'starting') {
    // No retry loop: the 4 s poll re-renders this turn when the new card lands.
    slot.replaceChildren(h('p', { class: 'meta' },
      'Starting a fresh sign-in — the new link will appear here in a moment.'));
    return;
  }
  if (body && body.status === 'answered') {
    restore();
    refreshConversation();
    return;
  }
  restore();
  widgetError(container, 'That sign-in is no longer waiting — try again for a fresh link.');
}

/**
 * A sign-in question that is no longer pending keeps a FORWARD action. The
 * bare faded line told the operator nothing they could do, and 29 of 30 live
 * sign-in cards were expired — the operator saw no link anywhere. The button
 * asks the server for the live run's link through the same one resolver the
 * pending card uses.
 *
 * The gate is `signin`, NOT `kind === 'secret'` (2026-09-29): a token-env
 * card (zclaude's "mint a new API key at the z.ai console") is a secret
 * question with no sign-in link, and "get a new link" on it is a lie that can
 * only answer 503. A non-pending row carries no `params` (the answer-privacy
 * rule), so the server sends the resolved `signin` marker at the top level —
 * derived from `params.signin` OR an `https://` auth_url, which is what keeps
 * the cards minted before the marker working.
 */
function settledSignInRow(req, fadedText) {
  if (req.kind !== 'secret' || req.signin !== true) {
    return h('div', { class: 'turn-assistant' }, h('p', { class: 'meta faded' }, fadedText));
  }
  const row = h('div', { class: 'turn-assistant' });
  const slot = h('div', { class: 'act-row' });
  const button = h('button', {
    class: 'act act-primary', type: 'button',
    'aria-label': 'Get a new sign-in link', title: 'Get a new sign-in link',
    onclick: () => resolveSignInLink(row, slot, button, req.request_id),
  }, 'Get a new link');
  slot.append(button);
  row.append(h('p', { class: 'meta faded' }, fadedText), slot);
  return row;
}


/** After a successful answer, bring the follow-up row (if any) into view
 *  immediately, so the operator sees it without hunting for it. */
function scrollFollowUpIntoView() {
  const row = document.getElementById('followup-row');
  if (row) row.scrollIntoView({ block: 'nearest' });
}

/** Display label for a worker cli, in the providerLabel idiom (2026-11-03,
 *  operator feedback tt-4dad9532115a): the operator reads a plain word, never
 *  a raw cli token or a model id. An UNRECOGNISED helper shows its OWN name in
 *  title case (2026-11-28: 'kgzclaude' -> 'Kgzclaude', 'mb-a5x' -> 'Mb-a5x')
 *  — never "A helper". Anything not name-shaped (empty, whitespace, null,
 *  undefined, non-strings, or model-id-like strings carrying '.', '[', '/',
 *  ':' or spaces) shows the neutral word "Assistant". */
function plainWorkerLabel(cli) {
  if (typeof cli !== 'string') return 'Assistant';
  const t = cli.trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(t)) return 'Assistant';
  const s = t.toLowerCase();
  // zclaude is a different provider (Z.ai), not Claude (2026-11-09 operator
  // feedback): the operator reads the helper it actually ran on.
  if (s === 'zclaude') return 'Z-Claude';
  if (s === 'claude' || s === 'gclaude' || s === 'dclaude') return 'Claude';
  if (s === 'agy' || s === 'agyc') return 'Antigravity';
  if (s === 'gemini') return 'Gemini';
  if (s === 'codex') return 'Codex';
  if (s === 'devin') return 'Devin';
  if (s === 'opencode') return 'OpenCode';
  if (s === 'kilo') return 'Kilo';
  // oclaude runs Claude Code on the Mac's local Ternary Bonsai 2.5 27B model via llama-server (switched from Ollama Qwen 3.5 9B 2026-11-29).
  if (s === 'oclaude') return 'Local (Bonsai)';
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

/** The model id as shown on a provenance / progress line (2026-11-08): verbatim
 *  except a leading `<cli>/` duplicate prefix is dropped (kilo ids arrive as
 *  `kilo/nvidia/nemotron-…:free`). Empty when no model was recorded. */
function workerModelShown(cli, model) {
  const m = String(model || '').trim();
  if (!m) return '';
  const c = String(cli || '').trim();
  const pre = c ? c + '/' : '';
  return pre && m.length > pre.length && m.slice(0, pre.length).toLowerCase() === pre.toLowerCase()
    ? m.slice(pre.length) : m;
}

/** CLIs whose effort rides INSIDE the model id (no separate effort flag): agy
 *  (`gemini-3.8-flash-high`) and devin (`swe-2-high`). Display-only split
 *  (2026-11-08): the stored model stays the raw served id. Kept for other
 *  code that gates on this set; splitModelEffort now splits for ANY cli. */
const SUFFIX_EFFORT_CLIS = new Set(['agy', 'devin']);
const EFFORT_WORDS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const EFFORT_MODIFIERS = new Set(['fast', 'priority', 'lightning', '1m']);
function splitModelEffort(cli, model, effort) {
  const e = String(effort || '').trim();
  const c = String(cli || '').trim().toLowerCase();
  const m = String(model || '').trim();
  if (!m) return { model, effort: e, variant: '' };
  const tokens = m.split('-');
  if (tokens.length < 2) return { model: m, effort: e, variant: '' };
  const last = tokens[tokens.length - 1].toLowerCase();
  const prev = tokens[tokens.length - 2].toLowerCase();
  let modelCore = m;
  let extractedEffort = '';
  let variant = '';
  if (EFFORT_MODIFIERS.has(last) && EFFORT_WORDS.has(prev) && tokens.length > 2) {
    modelCore = tokens.slice(0, -2).join('-');
    extractedEffort = prev;
    variant = last;
  } else if (EFFORT_WORDS.has(last) && tokens.length > 1) {
    modelCore = tokens.slice(0, -1).join('-');
    extractedEffort = last;
    variant = '';
  }
  // Use extracted effort only when no effort was provided; always return split model for display.
  return { model: modelCore, effort: e || extractedEffort, variant };
}

/**
 * Single mapping: readable model name + maker + variant from (cli, modelId).
 * modelId is the model AFTER splitModelEffort removed the effort.
 * Returns { maker, name, variant }. This is the ONE place readable names come from.
 */
function modelDisplay(cli, modelId) {
  const m = workerModelShown(cli, modelId);
  if (!m || m.toLowerCase() === 'cli default') return { maker: '', name: '', variant: '' };

  // Step 2: strip trailing :free / -free (dropped), [1m] => variant '1M context'
  let variant = '';
  let name = m;
  if (name.endsWith(':free')) name = name.slice(0, -5);
  else if (name.endsWith('-free')) name = name.slice(0, -5);
  if (name.endsWith('[1m]')) { name = name.slice(0, -4); variant = '1M context'; }
  // A trailing -1m token (devin ids: glm-5-2-1m) is the same 1M-context variant.
  if (name.toLowerCase().endsWith('-1m') && name.length > 3) {
    name = name.slice(0, -3);
    variant = variant ? variant + ', 1M context' : '1M context';
  }

  // Step 3: if name contains '/', keep only part after LAST '/' (vendor hint)
  let vendorHint = '';
  const lastSlash = name.lastIndexOf('/');
  if (lastSlash !== -1) {
    vendorHint = name.slice(0, lastSlash).toLowerCase();
    name = name.slice(lastSlash + 1);
  }

  // Step 4: Family rules (case-insensitive, first match wins)
  const lower = name.toLowerCase();
  let maker = '';
  let pretty = '';

  // Pattern: claude-<family>-X[-Y] or version-first claude-X[-Y]-<family>, then (-thinking)?
  const claudeMatch = lower.match(/^claude-(?:(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d{1,2}))?|(\d{1,2})(?:-(\d{1,2}))?-(opus|sonnet|haiku|fable))(-thinking)?$/);
  if (claudeMatch) {
    const fam = claudeMatch[1] || claudeMatch[6];
    const family = fam.charAt(0).toUpperCase() + fam.slice(1);
    const major = claudeMatch[2] || claudeMatch[4];
    const minor = claudeMatch[1] ? claudeMatch[3] : claudeMatch[5];
    pretty = minor === undefined ? `${family} ${major}` : `${family} ${major}.${minor}`;
    if (claudeMatch[7] === '-thinking') variant = variant ? variant + ', thinking' : 'thinking';
    maker = 'Claude';
  } else if (lower === 'opus' || lower === 'sonnet' || lower === 'haiku' || lower === 'fable') {
    pretty = lower.charAt(0).toUpperCase() + lower.slice(1);
    maker = 'Claude';
  } else if (lower.startsWith('gemini-')) {
    pretty = prettifyModelName(name);
    maker = 'Google';
  } else if (lower.startsWith('gpt-') || /^o\d/.test(lower)) {
    pretty = prettifyModelName(name);
    maker = 'OpenAI';
  } else if (lower.startsWith('glm-')) {
    pretty = prettifyModelName(name);
    maker = 'Z.ai';
  } else if (lower.startsWith('swe-')) {
    pretty = prettifyModelName(name);
    maker = 'Cognition';
  } else if (lower.startsWith('deepseek-')) {
    pretty = prettifyModelName(name);
    maker = 'DeepSeek';
  } else if (lower.startsWith('mimo-')) {
    pretty = prettifyModelName(name);
    maker = 'Xiaomi';
  } else if (lower.startsWith('nemotron-')) {
    pretty = prettifyModelName(name);
    maker = 'NVIDIA';
  } else if (lower.startsWith('north-')) {
    pretty = prettifyModelName(name);
    maker = 'Cohere';
  } else {
    pretty = prettifyModelName(name);
    // Map vendor hint to maker
    const vendorMap = {
      nvidia: 'NVIDIA', cohere: 'Cohere', openai: 'OpenAI',
      anthropic: 'Claude', google: 'Google', deepseek: 'DeepSeek',
      qwen: 'Qwen', moonshotai: 'Moonshot', 'z-ai': 'Z.ai'
    };
    maker = vendorMap[vendorHint] || '';
  }

  // Step 6: Maker shown only when cli is aggregator AND maker != cli's own maker AND name doesn't start with maker
  const cliLower = String(cli || '').trim().toLowerCase();
  const ownMaker = (() => {
    if (['claude', 'gclaude', 'dclaude'].includes(cliLower)) return 'Claude';
    if (cliLower === 'zclaude') return 'Z.ai';
    if (['agy', 'agyc', 'gemini'].includes(cliLower)) return 'Google';
    if (cliLower === 'codex') return 'OpenAI';
    if (cliLower === 'devin') return 'Cognition';
    if (['opencode', 'kilo'].includes(cliLower)) return '';
    return '';
  })();
  const aggregators = new Set(['devin', 'agy', 'agyc', 'opencode', 'kilo']);
  const showMaker = aggregators.has(cliLower) && maker && maker !== ownMaker && !pretty.toLowerCase().startsWith(maker.toLowerCase());
  return { maker: showMaker ? maker : '', name: pretty, variant };
}

/** Prettify a model name per token rules (step 5). */
function prettifyModelName(name) {
  // Dashed versions ("5-6", "k2-6") are ONE dotted token ("5.6", "k2.6"); a run
  // starts at a 1-2 digit token (or one letter + 1-2 digits) and takes the
  // following 1-2 digit tokens. A build/date number (a 3+ digit token before the
  // run, or a leading-zero 2-digit token in it: 02-15) is never merged.
  const raw = name.split('-');
  const tokens = [];
  for (let i = 0; i < raw.length; i++) {
    const startsRun = /^\d{1,2}$/.test(raw[i]) || /^[a-z]\d{1,2}$/i.test(raw[i]);
    if (!startsRun) { tokens.push(raw[i]); continue; }
    const dateLike = i > 0 && /^\d{3,}$/.test(raw[i - 1]);
    const run = [raw[i]];
    let j = i + 1;
    while (!dateLike && j < raw.length && /^\d{1,2}$/.test(raw[j])) { run.push(raw[j]); j++; }
    if (run.some((t) => /^0\d$/.test(t))) { tokens.push(raw[i]); continue; }
    tokens.push(run.join('.'));
    i = j - 1;
  }
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].toLowerCase();
    // gpt / glm / swe / oss => upper-case
    if (t === 'gpt' || t === 'glm' || t === 'swe' || t === 'oss') {
      out.push(t.toUpperCase());
    } else if (t === 'deepseek') {
      out.push('DeepSeek');
    } else if (t === 'mimo') {
      out.push('MiMo');
    } else if (/^\d+(\.\d+)?b$/.test(t)) {
      out.push(t.slice(0, -1).toUpperCase() + 'B');
    } else if (/^a\d+b$/.test(t)) {
      // drop
    } else if (/^v\d/.test(t)) {
      out.push('V' + t.slice(1));
    } else if (/^\d+(\.\d+)*$/.test(t)) {
      out.push(t); // pure version
    } else if (/^o\d/.test(t)) {
      out.push(t); // o3, o4, etc.
    } else {
      out.push(t.charAt(0).toUpperCase() + t.slice(1));
    }
  }
  // Join: GPT/SWE token followed by version or OSS joins with '-'
  let result = '';
  for (let i = 0; i < out.length; i++) {
    if (i > 0) {
      const prev = out[i - 1];
      const cur = out[i];
      if ((prev === 'GPT' || prev === 'SWE') && (/^\d+(\.\d+)*$/.test(cur) || cur === 'OSS')) {
        result += '-' + cur;
      } else {
        result += ' ' + cur;
      }
    } else {
      result = out[i];
    }
  }
  return result;
}

/** Display label for an oauth widget's provider. No allowlist is duplicated
 *  here — the server already rejected anything not in OAUTH_PROVIDERS. */
function providerLabel(p) {
  if (p === 'google') return 'Google';
  // agy's sign-in link IS an accounts.google.com consent page (2026-09-29):
  // the operator is signing in to Google, and "Agy" is the name of a CLI
  // installed on one machine — the answer register allows no such leak onto a
  // button. Any other provider keeps the titlecase.
  if (p === 'agy') return 'Google';
  const s = String(p);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---------------------------------------------------------------------------
// form widget drafts (vi-6f1d767dd640) — an abandoned sheet survives reload;
// nothing lands server-side until the single Submit.
// ---------------------------------------------------------------------------

const FORM_DRAFT_PREFIX = 'vi.form.';

function formDraftKey(requestId) {
  return FORM_DRAFT_PREFIX + requestId;
}

function readFormDraft(requestId) {
  try {
    const raw = JSON.parse(localStorage.getItem(formDraftKey(requestId)) || 'null');
    return raw && typeof raw === 'object' && !Array.isArray(raw) && raw.answers &&
      typeof raw.answers === 'object' && !Array.isArray(raw.answers) ? raw.answers : {};
  } catch {
    return {};
  }
}

function writeFormDraft(requestId, answers) {
  try {
    localStorage.setItem(formDraftKey(requestId), JSON.stringify({ answers, updatedAt: Date.now() }));
  } catch { /* private mode: the draft lives for the page only */ }
}

function clearFormDraft(requestId) {
  try { localStorage.removeItem(formDraftKey(requestId)); } catch { /* ignore */ }
}

function renderWidgetCard(taskId, req) {
  const kind = req && req.kind;
  const params = parseParams(req);

  // The switch covers exactly the seven kinds; anything else is invalid.
  switch (kind) {
    case 'secret': {
      // stdin-answer auth requests (S3/S4) carry the provider's sign-in link
      // in params.auth_url — the operator taps the control, approves on the
      // provider's page, and types the code it shows into this same field.
      //
      // The URL is NOT used here: resolveSignInLink fetches a live one at tap
      // time, because params.auth_url is dead within a minute of rendering
      // while this card can live a quarter of an hour. The control renders
      // whether or not the row carried a URL — a card minted before the link
      // existed must never render with no action, which is how the operator
      // ended up with no link at all (2026-09-28).
      // Cards minted before provider rode params (and kinds that never carry
      // it) keep a generic label instead of 'Undefined'.
      //
      // The link control is for SIGN-IN cards only (2026-09-29): a `secret`
      // question with no provider link (zclaude's "mint a new API key") is
      // not a sign-in, and offering it a button that can only 503 is a dead
      // control. The marker is `params.signin`, with the pre-marker
      // `auth_url` fallback so every card minted before it keeps working.
      const signinCard = params.signin === true ||
        (typeof params.auth_url === 'string' && params.auth_url.startsWith('https://'));
      const authProvider = params.provider ? providerLabel(params.provider) : 'sign-in';
      const card = h('div', { class: 'widget', dataset: { widgetKind: 'secret' } });
      const input = h('input', {
        class: 'field', type: 'password', autocomplete: 'new-password',
        placeholder: typeof params.placeholder === 'string' ? params.placeholder : '',
        'aria-label': req.prompt,
      });
      const parts = [];
      if (signinCard) {
        const linkSlot = h('div', { class: 'act-row' });
        const linkButton = h('button', {
          class: 'act act-primary with-icon', type: 'button',
          'aria-label': 'Continue with ' + authProvider,
          title: 'Continue with ' + authProvider,
          onclick: () => resolveSignInLink(card, linkSlot, linkButton, req.request_id),
        }, externalLinkIcon(16, 'currentColor'), 'Continue with ' + authProvider);
        linkSlot.append(linkButton);
        parts.push(linkSlot);
      }
      parts.push(
        input,
        h('div', { class: 'act-row' },
          h('button', {
            class: 'act act-primary icon-btn', type: 'button',
            'aria-label': 'Send answer', title: 'Send answer',
            onclick: async () => {
              const value = input.value;
              if (!value) return widgetError(card, 'Enter a value first.');
              if (value.length > 1000) return widgetError(card, 'Value must be at most 1000 characters.');
              try {
                await submitAnswer(taskId, req, { kind: 'secret', value });
                input.value = '';
                markAnswered(card, req);
              } catch (e) {
                if (e.status !== 401) widgetError(card, e.message);
              }
            },
          }, planeIcon(18, 'currentColor'))),
        h('p', { class: 'meta' }, 'Sent through this app only — never as a plain message.'),
      );
      card.append(...parts);
      return card;
    }

    case 'text': {
      const multiline = params.multiline === true;
      const input = multiline
        ? h('textarea', {
            class: 'field',
            placeholder: typeof params.placeholder === 'string' ? params.placeholder : '',
            'aria-label': req.prompt,
          })
        : h('input', {
            class: 'field', type: 'text',
            placeholder: typeof params.placeholder === 'string' ? params.placeholder : '',
            'aria-label': req.prompt,
          });
      const card = h('div', { class: 'widget', dataset: { widgetKind: 'text' } },
        input,
        h('div', { class: 'act-row' },
          h('button', {
            class: 'act act-primary icon-btn', type: 'button',
            'aria-label': 'Send answer', title: 'Send answer',
            onclick: async () => {
              const value = input.value;
              if (!value.trim()) return widgetError(card, 'Enter a value first.');
              if (value.length > 10000) return widgetError(card, 'That answer is too long — keep it under 10,000 characters.');
              try {
                await submitAnswer(taskId, req, { kind: 'text', value });
                input.value = '';
                markAnswered(card, req);
              } catch (e) {
                if (e.status !== 401) widgetError(card, e.message);
              }
            },
          }, planeIcon(18, 'currentColor'))),
      );
      return card;
    }

    case 'choice': {
      const options = Array.isArray(params.options) ? params.options : [];
      if (options.length === 0) return invalidWidgetCard(kind);
      const card = h('div', { class: 'widget', role: 'radiogroup', 'aria-label': req.prompt, dataset: { widgetKind: 'choice' } });
      const sendBtn = h('button', {
        class: 'act act-primary icon-btn', type: 'button', disabled: true,
        'aria-label': 'Send answer', title: 'Send answer',
      }, planeIcon(18, 'currentColor'));
      const optionEls = options.map((opt) => {
        const dot = h('span', { class: 'option-dot' });
        const el = h('button', {
          class: 'option', type: 'button', role: 'radio', 'aria-checked': 'false',
          onclick: () => {
            state.choice.set(req.request_id, opt);
            // Picking an option clears the typed lane (type-or-record).
            escape.value = '';
            for (const o of optionEls) {
              const checked = o.dataset.optValue === opt;
              o.setAttribute('aria-checked', checked ? 'true' : 'false');
              // Element.replaceChildren(null) stringifies the argument into a
              // literal "null" text node — DOM APIs called directly (not
              // through the h() helper, which filters falsy children) must
              // never receive null/undefined as an argument.
              const dot = o.querySelector('.option-dot');
              if (checked) dot.replaceChildren(h('span', { class: 'option-dot-fill' }));
              else dot.replaceChildren();
            }
            sendBtn.disabled = false;
          },
        }, dot, opt);
        el.dataset.optValue = opt;
        return el;
      });
      // Type-or-record (operator 2026-11-27): the same escape field and
      // record button the form steps carry — the operator is not limited to
      // the offered options. A typed or spoken value rides the choice answer
      // unchanged (the server accepts an option label or the operator's own
      // text); a typed answer un-checks the picked option.
      const escape = h('input', {
        class: 'field choice-escape', type: 'text',
        placeholder: 'Or type your own answer',
        'aria-label': req.prompt + ' — own answer',
      });
      escape.addEventListener('input', () => {
        const text = escape.value.trim();
        const picked = state.choice.get(req.request_id);
        if (text) {
          state.choice.set(req.request_id, text);
          for (const o of optionEls) {
            o.setAttribute('aria-checked', 'false');
            const dot = o.querySelector('.option-dot');
            if (dot) dot.replaceChildren();
          }
          sendBtn.disabled = false;
        } else if (picked !== undefined && !options.includes(picked)) {
          // Clearing the field withdraws a TYPED answer only — never a
          // picked option (the option tap already emptied the field).
          state.choice.delete(req.request_id);
          sendBtn.disabled = true;
        }
      });
      const rec = stepRecorderControls('choice:' + req.request_id, 'Record a spoken answer', (transcript) => {
        state.choice.set(req.request_id, transcript);
        escape.value = transcript;
        for (const o of optionEls) {
          o.setAttribute('aria-checked', 'false');
          const dot = o.querySelector('.option-dot');
          if (dot) dot.replaceChildren();
        }
        sendBtn.disabled = false;
      }, () => {});
      const parts = [...optionEls, escape];
      if (rec) parts.push(rec.btn, rec.status);
      parts.push(sendBtn);
      card.append(...parts);
      sendBtn.addEventListener('click', async () => {
        const value = state.choice.get(req.request_id);
        if (!value) return;
        try {
          await submitAnswer(taskId, req, { kind: 'choice', value });
          state.choice.delete(req.request_id);
          markAnswered(card, req);
        } catch (e) {
          if (e.status !== 401) widgetError(card, e.message);
        }
      });
      return card;
    }

    case 'confirm': {
      const card = h('div', { class: 'widget', dataset: { widgetKind: 'confirm' } },
        h('div', { class: 'act-row' },
          h('button', {
            class: 'act act-primary with-icon', type: 'button',
            'aria-label': 'Confirm', title: 'Confirm',
            onclick: async () => {
              try {
                await submitAnswer(taskId, req, { kind: 'confirm', confirmed: true });
                markAnswered(card, req);
              } catch (e) {
                if (e.status !== 401) widgetError(card, e.message);
              }
            },
          }, checkIcon(16, 'currentColor'), 'Confirm'),
          h('button', {
            class: 'act act-quiet with-icon', type: 'button',
            'aria-label': "Don't", title: "Don't",
            onclick: async () => {
              try {
                await submitAnswer(taskId, req, { kind: 'confirm', confirmed: false });
                markAnswered(card, req);
              } catch (e) {
                if (e.status !== 401) widgetError(card, e.message);
              }
            },
          }, crossIcon(16, 'currentColor'), "Don't")),
      );
      return card;
    }

    case 'oauth': {
      // auth_url arrives only after the backend mints it; until then the card
      // shows the preparing state and the 4 s poll picks the URL up.
      const authUrl = typeof params.auth_url === 'string' && params.auth_url.startsWith('https://')
        ? params.auth_url
        : null;
      const userCode = typeof params.user_code === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{3,15}$/.test(params.user_code)
        ? params.user_code
        : null;
      const card = h('div', { class: 'widget', dataset: { widgetKind: 'oauth' } },
        userCode ? h('p', { class: 'meta' }, 'Enter this code on the page that opens:') : false,
        userCode ? h('code', { class: 'user-code' }, userCode) : false,
        authUrl
          ? h('div', { class: 'act-row' },
              h('a', {
                class: 'act act-primary with-icon', href: authUrl, target: linkTargetFor(authUrl), rel: 'noopener',
                'aria-label': 'Continue with ' + providerLabel(params.provider),
                title: 'Continue with ' + providerLabel(params.provider),
                onclick: (ev) => { ev.preventDefault(); window.open(authUrl, '_blank', 'noopener'); },
              }, externalLinkIcon(16, 'currentColor'), 'Continue with ' + providerLabel(params.provider)))
          : h('p', { class: 'meta' }, 'Preparing the ' + providerLabel(params.provider) + ' link…'),
        params.confirmable === true
          ? h('div', { class: 'act-row' },
              h('button', {
                class: 'act act-quiet icon-btn', type: 'button',
                'aria-label': "I've finished", title: "I've finished",
                onclick: async () => {
                  try {
                    await submitAnswer(taskId, req, { kind: 'oauth', confirmed: true });
                    markAnswered(card, req);
                  } catch (e) {
                    if (e.status !== 401) widgetError(card, e.message);
                  }
                },
              }, checkIcon(18, 'currentColor')))
          : false,
        h('p', { class: 'meta' }, 'The task continues automatically once ' + providerLabel(params.provider) + ' authorization completes.'),
      );
      return card;
    }

    case 'file': {
      const accept = Array.isArray(params.accept) && params.accept.length
        ? params.accept.join(',') : '';
      // Request-scoped cap only (vi-39ab14f84f14): when params.max_bytes is
      // absent there is no client-side size limit either — the server mirrors.
      const maxBytes = Number.isInteger(params.max_bytes) ? params.max_bytes : undefined;
      const picker = h('input', {
        class: 'field', type: 'file',
        accept: accept || undefined,
        'aria-label': req.prompt,
      });
      const card = h('div', { class: 'widget', dataset: { widgetKind: 'file' } },
        picker,
        h('div', { class: 'act-row' },
          h('button', {
            class: 'act act-primary icon-btn', type: 'button',
            'aria-label': 'Upload', title: 'Upload',
            onclick: async () => {
              const file = picker.files && picker.files[0];
              if (!file) return widgetError(card, 'Choose a file first.');
              const extOk = !Array.isArray(params.accept) || !params.accept.length ||
                params.accept.some((ext) => file.name.toLowerCase().endsWith(String(ext).toLowerCase()));
              if (!extOk) return widgetError(card, 'Allowed types: ' + params.accept.join(', '));
              if (maxBytes !== undefined && file.size > maxBytes) {
                return widgetError(card, 'File is larger than the ' + Math.round(maxBytes / 1048576) + ' MB limit.');
              }
              const fd = new FormData();
              fd.append('file', file, file.name);
              try {
                await api('/tasks/' + encodeURIComponent(taskId) +
                  '/inputs/' + encodeURIComponent(req.request_id), { method: 'POST', body: fd });
                picker.value = '';
                markAnswered(card, req);
              } catch (e) {
                if (e.status !== 401) widgetError(card, e.message);
              }
            },
          }, uploadIcon(18, 'currentColor'))),
        h('p', { class: 'meta' },
          (maxBytes !== undefined ? 'Up to ' + Math.round(maxBytes / 1048576) + ' MB' : 'No size limit')
            + (accept ? ' · ' + accept : '')),
      );
      return card;
    }

case 'form': {
      const steps = Array.isArray(params.steps) ? params.steps : null;
      if (!steps || steps.length === 0) return invalidWidgetCard(kind);
      // The widget card every render pass appends into — once missing here,
      // renderForm threw `card is not defined` and the whole conversation
      // view hung on "Loading…" (vi-dac75d219022, 2026-11-01).
      const card = h('div', { class: 'widget', dataset: { widgetKind: 'form' } });
      const answerable = steps.filter((s) => s && s.locked !== true);
      const draft = readFormDraft(req.request_id);
      let currentStep = 0;
      const answers = {};      // stepId -> the effective answer (option label or free text)
      const freeText = {};     // stepId -> the escape-field element
      const optionEls = {};    // stepId -> the option row elements
      // Seed answers: saved draft first, then each step's suggested default.
      if (draft && typeof draft === 'object') {
        for (const s of steps) {
          if (!s || s.locked === true || typeof s.id !== 'string' || typeof draft[s.id] !== 'string') continue;
          // A choice step's typed lane (type-or-record, 2026-11-27): a saved
          // value that is not one of its options IS the operator's own
          // typed/recorded answer — seed it back; the escape field shows it.
          answers[s.id] = draft[s.id];
        }
      }
      for (const s of steps) {
        if (!s || s.locked === true || (typeof answers[s.id] === 'string' && answers[s.id].length > 0)) continue;
        const opts = Array.isArray(s.options) ? s.options : [];
        if (typeof s.preselected === 'string' && opts.some((o) => o && o.label === s.preselected)) {
          answers[s.id] = s.preselected;
        }
      }
      const attachments = {};  // stepId -> accepted File objects
      let progressEl = null;
      let submitBtn = null;

      const syncStep = (step, value) => {
        answers[step.id] = value;
        writeFormDraft(req.request_id, answers);
      };

      /** Re-read the answered count into the progress line and the submit
       *  gate — the inline update path for typed/recorded answers (a full
       *  re-render would rebuild the field mid-keystroke and drop the text).
       *  A no-op before renderForm has run. */
      const refreshProgress = () => {
        if (!progressEl) return;
        const done = answerable.filter((s) => (answers[s.id] || '').length > 0).length;
        progressEl.replaceChildren(document.createTextNode(
          'Step ' + (currentStep + 1) + ' of ' + steps.length + ' · ' + done + ' answered'));
        if (submitBtn) submitBtn.disabled = done < answerable.length;
      };

      const prevStep = () => {
        if (currentStep > 0) currentStep--;
        renderForm();
      };

      const nextStep = () => {
        if (currentStep < steps.length - 1) currentStep++;
        else submitForm();
        renderForm();
      };

      const submitForm = async () => {
        const payload = {};
        for (const step of answerable) {
          if (typeof answers[step.id] === 'string' && answers[step.id]) payload[step.id] = answers[step.id];
        }
        if (Object.keys(payload).length === 0) return;
        try {
          await submitAnswer(taskId, req, { kind: 'form', answers: payload });
          clearFormDraft(req.request_id);
          markAnswered(card, req);
        } catch (e) {
          if (e.status !== 401) widgetError(card, e.message);
        }
      };

      const renderStep = (step, index) => {
        if (!step || typeof step.id !== 'string') return null;
        const isLast = index === steps.length - 1;
        const isFirst = index === 0;
        const optionals = Array.isArray(step.options) ? step.options : [];
        const type = step.type === undefined || step.type === null ? 'choice' : step.type;

        const stepEl = h('div', { class: 'wizard-step' });

        // Step header with title and step navigator
        const navEl = h('div', { class: 'wizard-nav' });
        if (!isFirst) {
          navEl.append(
            h('button', {
              class: 'act act-quiet', type: 'button',
              'aria-label': 'Go to previous step',
              onclick: prevStep,
            }, 'Back')
          );
        }
        navEl.append(h('span', { class: 'wizard-step-cur' }, 'Step ' + (index + 1) + ' of ' + steps.length));
        if (!isLast) {
          navEl.append(
            h('button', {
              class: 'act act-primary', type: 'button',
              'aria-label': 'Go to next step',
              onclick: nextStep,
            }, 'Next')
          );
        }
        stepEl.append(navEl);

        // Step title
        const titleEl = h('div', { class: 'wizard-step-title' }, String(step.title || ''));
        stepEl.append(titleEl);

        // Step content based on type
        if (step.locked === true) {
          stepEl.append(h('div', { class: 'wizard-step-locked' },
            checkIcon(14, 'currentColor'), ' ', String(step.answer || '')));
          answers[step.id] = String(step.answer || '');
          return stepEl;
        }

        if (type === 'choice' && optionals.length > 0) {
          const group = h('div', { class: 'wizard-options', role: 'radiogroup', 'aria-label': String(step.title || '') });
          optionEls[step.id] = [];
          optionals.forEach((opt) => {
            if (!opt || typeof opt.label !== 'string') return;
            const isSel = answers[step.id] === opt.label;
            const row = h('button', {
              class: 'option form-option', type: 'button', role: 'radio',
              'aria-checked': answers[step.id] === opt.label ? 'true' : 'false',
              onclick: () => {
                answers[step.id] = opt.label;
                syncStep(step, opt.label);
                renderForm();
              },
            }, h('span', { class: 'option-dot' }, isSel ? h('span', { class: 'option-dot-fill' }) : null),
                 h('span', { class: 'form-option-text' },
                    h('span', { class: 'form-option-label' }, opt.label),
                    h('span', { class: 'form-option-note' }, String(opt.note || ''))));
            row.dataset.optValue = opt.label;
            optionEls[step.id].push(row);
            group.append(row);
          });
          stepEl.append(group);
          // Type-or-record (operator 2026-11-27): the same escape field and
          // record button the text steps carry — the operator is not limited
          // to the offered options. A typed or spoken answer replaces the
          // picked option; picking an option clears the typed text.
          const escape = h('input', {
            class: 'field wizard-escape', type: 'text',
            placeholder: 'Or type your own answer',
            'aria-label': String(step.title || '') + ' — own answer',
          });
          if (answers[step.id] && !optionals.some((o) => o && o.label === answers[step.id])) {
            escape.value = answers[step.id];
          }
          escape.addEventListener('input', () => {
            const text = escape.value.trim();
            if (text) {
              answers[step.id] = text;
              // Inline update, no re-render — un-checking a picked row must
              // also empty its dot, or the fill child outlives the un-check
              // (styles.css fills .option-dot-fill unconditionally; the
              // single-widget path does the same).
              for (const o of (optionEls[step.id] || [])) {
                o.setAttribute('aria-checked', 'false');
                const dot = o.querySelector('.option-dot');
                if (dot) dot.replaceChildren();
              }
            } else {
              delete answers[step.id];
            }
            syncStep(step, answers[step.id] || '');
            refreshProgress();
          });
          freeText[step.id] = escape;
          stepEl.append(escape);
          const rec = stepRecorderControls(req.request_id + ':' + step.id, 'Record voice answer',
            (transcript) => { answers[step.id] = transcript; syncStep(step, transcript); },
            () => renderForm());
          if (rec) { stepEl.append(rec.btn, rec.status); }
        } else if (type === 'text') {
          const escape = h('input', {
            class: 'field wizard-escape', type: 'text',
            placeholder: 'Or type your own answer',
            'aria-label': String(step.title || '') + ' — own answer',
          });
          escape.addEventListener('input', () => {
            const text = escape.value.trim();
            if (text) {
              answers[step.id] = text;
              for (const o of (optionEls[step.id] || [])) o.setAttribute('aria-checked', 'false');
            } else {
              delete answers[step.id];
            }
            syncStep(step, answers[step.id] || '');
            // Inline update, not a full re-render: the re-render rebuilt the
            // field mid-keystroke and dropped the visible text (the draft
            // kept it; the DOM never showed it).
            refreshProgress();
          });
          freeText[step.id] = escape;
          stepEl.append(escape);

          // Record button — the shared step recorder (type-or-record,
          // 2026-11-27); the transcript lands as the step's answer.
          const rec = stepRecorderControls(req.request_id + ':' + step.id, 'Record voice answer',
            (transcript) => { answers[step.id] = transcript; syncStep(step, transcript); },
            () => renderForm());
          if (rec) { stepEl.append(rec.btn, rec.status); }
        } else if (type === 'file') {
          const accept = Array.isArray(step.accept) && step.accept.length
            ? step.accept.join(',') : '';
          const picker = h('input', {
            class: 'field', type: 'file',
            accept: accept || undefined,
            'aria-label': step.prompt || req.prompt,
          });
          stepEl.append(picker);

          // Attach control - show uploaded files
          const filesList = h('div', { class: 'wizard-attach-list' });
          stepEl.append(filesList);

          // Attach button
          const attachBtn = h('button', {
            class: 'act act-quiet wizard-att', type: 'button',
            'aria-label': 'Attach files',
            title: 'Attach files',
            onclick: () => picker.click(),
          }, 'Attach');
          stepEl.append(attachBtn);

          // Drag-drop area
          const dropZone = h('div', { class: 'wizard-drop-zone', 'aria-label': 'Drag and drop files here' });
          stepEl.append(dropZone);

          // Handle file pick
          const handleFiles = (pickedFiles) => {
            for (const f of pickedFiles) {
              const ext = f.name.slice(f.name.lastIndexOf('.') + 1).toLowerCase();
              const isImage = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext);
              if (f.size > 26214400) {
                showNotice('File ' + f.name + ' is too large (max 25 MB).');
                continue;
              }
              // Read file for thumbnail
              const reader = new FileReader();
              reader.onload = (e) => {
                const thumbnail = h('img', {
                  class: 'wizard-attach-thumb',
                  src: e.target.result,
                  alt: f.name,
                });
                const chip = h('div', { class: 'wizard-attach-chip' },
                  thumbnail,
                  h('span', { class: 'wizard-attach-name' }, f.name),
                  h('button', {
                    class: 'wizard-attach-remove', type: 'button',
                    'aria-label': 'Remove ' + f.name,
                    title: 'Remove',
                    onclick: () => {
                      delete attachments[step.id].name;
                      renderForm();
                    },
                  }, '×'));
                filesList.append(chip);
                if (!attachments[step.id]) attachments[step.id] = [];
                attachments[step.id].push(f);
              };
              reader.readAsDataURL(f);
            }
            renderForm();
          };

          picker.addEventListener('change', (e) => handleFiles(Array.from(e.target.files || [])));
          dropZone.addEventListener('click', () => picker.click());

          // Handle drag-over and drop
          dropZone.addEventListener('dragover', (e) => {
            e.preventDefault();
            dropZone.classList.add('wizard-drop-zone-active');
          });
          dropZone.addEventListener('dragleave', (e) => {
            e.preventDefault();
            dropZone.style.borderColor = '';
          });
          dropZone.addEventListener('drop', (e) => {
            e.preventDefault();
            dropZone.style.borderColor = '';
            const files = Array.from(e.dataTransfer.files || []);
            handleFiles(files);
          });
        } else {
          // Free-form text step with own answer
          const escape = h('input', {
            class: 'field wizard-escape', type: 'text',
            placeholder: 'Or type your own answer',
            'aria-label': String(step.title || '') + ' — own answer',
          });
          escape.addEventListener('input', () => {
            const text = escape.value.trim();
            if (text) {
              answers[step.id] = text;
              for (const o of (optionEls[step.id] || [])) o.setAttribute('aria-checked', 'false');
            } else {
              delete answers[step.id];
            }
            syncStep(step, answers[step.id] || '');
            // Inline update, not a full re-render: the re-render rebuilt the
            // field mid-keystroke and dropped the visible text (the draft
            // kept it; the DOM never showed it).
            refreshProgress();
          });
          freeText[step.id] = escape;
          stepEl.append(escape);

          // Record button — the shared step recorder (type-or-record,
          // 2026-11-27); the transcript lands as the step's answer.
          const rec = stepRecorderControls(req.request_id + ':' + step.id, 'Record voice answer',
            (transcript) => { answers[step.id] = transcript; syncStep(step, transcript); },
            () => renderForm());
          if (rec) { stepEl.append(rec.btn, rec.status); }
        }

        return stepEl;
      };

      const renderForm = () => {
        // Clear card
        card.replaceChildren();

        // Progress
        progressEl = h('p', { class: 'meta form-progress' });
        card.append(progressEl);

        // Render current step
        const step = steps[currentStep];
        const stepNode = renderStep(step, currentStep);
        if (stepNode) card.append(stepNode);

        // Submit button (only on last step). Re-appended on every render:
        // replaceChildren() above detaches the previous one, and the old
        // `if (!submitBtn)` guard then left the form with NO submit control
        // after any re-render on the last step (an option tap, a transcript).
        if (currentStep === steps.length - 1) {
          if (!submitBtn) {
            submitBtn = h('button', {
              class: 'act act-primary form-submit', type: 'button', disabled: true,
              'aria-label': 'Submit answers', title: 'Submit answers',
              onclick: submitForm,
            }, 'Submit answers');
          }
          card.append(submitBtn);
        } else {
          if (submitBtn) {
            submitBtn.remove();
            submitBtn = null;
          }
        }
        // Progress text + submit gate — one writer for the render path and
        // the inline typed/recorded-answer path (refreshProgress).
        refreshProgress();
      };

      renderForm();
      return card;
    }

    default:
      return invalidWidgetCard(kind);
  }
}

// Device metadata (schema v19, 2026-09-30): four read-only facts about the
// device the task was ASKED from, sent with every create so the routing and
// destination workers never have to ask "Android or iPhone?". Collected once
// here — the same moment the surface hint is captured — and sent
// UNCONDITIONALLY on both body shapes. Every field degrades independently:
// anything unavailable is sent empty and the server stores NULL for it.
// Known boundary: iPadOS 13+ reports a desktop-class UA, so an iPad labels
// itself macOS — accepted v1 behavior.
function deviceMetaFields() {
  let deviceOs = '';
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/.test(ua)) deviceOs = 'iOS';
  else if (/Android/.test(ua)) deviceOs = 'Android';
  else {
    const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    if (/Win/i.test(p)) deviceOs = 'Windows';
    else if (/Mac/i.test(p)) deviceOs = 'macOS';
    else if (/CrOS/.test(ua)) deviceOs = 'ChromeOS';
    else if (/Linux/i.test(p)) deviceOs = 'Linux';
    else deviceOs = p;
  }
  // The Android wrapper is a plain WebView, which never matches
  // display-mode: standalone — its VoiceInboxApp UA token is the only signal
  // that the operator is in the installed app, not a browser tab.
  const standalone =
    /VoiceInboxApp\//.test(ua) ||
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    navigator.standalone === true;
  const fields = {
    device_os: deviceOs,
    device_install: standalone ? 'app' : 'browser',
    device_timezone: '',
    device_locale: navigator.language || '',
  };
  try {
    fields.device_timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch (e) { /* timezone unavailable — sent empty, server stores NULL */ }
  return fields;
}

// ---------------------------------------------------------------------------
// Creating tasks (E17) — one helper, two entry points.
// ---------------------------------------------------------------------------

/**
 * The single create path. `continuesTaskId` names the conversation to join
 * (§3.2 takes any task id in it, and latest_task_id is the freshest routing).
 * `steer` rides along only for a live conversation — that is what makes a
 * follow-up mean "actually, do it this way" instead of "and also this".
 */
/** One idempotency key per send (audit-fix wave AF-05): createTask mints it
 *  once and every attempt of that send (the status-0 retry below) carries the
 *  same value, so the server answers a retry after a lost response with the
 *  task the first attempt created. '' when the browser has no crypto; the
 *  send then goes without a key, exactly as before. */
function newClientRequestId() {
  const c = window.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  if (c && typeof c.getRandomValues === 'function') {
    return Array.from(c.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return '';
}

async function createTask({ text, blob, files, audioName, continuesTaskId, steer, intent, feedbackAbout, modelSelect, forkOf, forkTitle }) {
  // P6: the surface hint — which device class the operator ASKED from, read
  // once here because this is the only moment it is knowable. `<= 680` is the
  // CSS phone breakpoint (`@media (max-width: 680px)`), not a second number:
  // at exactly 680 the class and the media query must agree or the answer
  // flips layout on the device that asked for it. Sent UNCONDITIONALLY on both
  // body shapes (the server reads both), which is why not one of the seven
  // createTask call sites changed — the hint is a property of the app, not of
  // any particular caller.
  const surface = window.innerWidth <= 680 ? 'phone' : 'desktop';
  const device = deviceMetaFields();
  const clientRequestId = newClientRequestId();
  // prompt-model-steering WP3 (2026-12-06 SPEC §2.3): a held operator pick —
  // the per-prompt override or the creation selector — rides the SAME body
  // shapes as an envelope object (JSON body field) or its JSON-string form
  // (the multipart value part the server's validate-and-degrade gate reads).
  // Absent ⇒ today's payload byte-identically.
  let body;
  if (blob || (files && files.length > 0)) {
    // Mirror of the relay's MAX_BODY_BYTES (90 MiB): refuse before uploading anything.
    const sendBytes = (files || []).reduce((n, f) => n + f.size, blob ? blob.size : 0);
    if (sendBytes > 94371840) {
      throw new ApiError(413, 'That is ' + Math.ceil(sendBytes / 1048576) + ' MB — over the 90 MB limit per send. Send fewer attachments at a time.');
    }
    // A FormData body is single-use once sent, so every attempt rebuilds it.
    const buildForm = () => {
      const fd = new FormData();
      if (blob) fd.append('audio', blob, audioName || 'task.webm');
      for (const f of files || []) fd.append('files', f, f.name);
      if (text) fd.append('text', text);
      if (continuesTaskId) fd.append('continues', continuesTaskId);
      if (steer) fd.append('steer', steer);
      if (intent) fd.append('intent', intent);
      if (modelSelect && typeof modelSelect === 'object' && modelSelect.cli) {
        fd.append('model_select', JSON.stringify(modelSelect));
      }
      fd.append('shell', SHELL_VERSION);
      if (feedbackAbout) fd.append('feedback_about', feedbackAbout);
      if (forkOf) fd.append('fork_of', forkOf);
      if (forkTitle) fd.append('fork_title', forkTitle);
      fd.append('surface', surface);
      fd.append('device_os', device.device_os);
      fd.append('device_install', device.device_install);
      fd.append('device_timezone', device.device_timezone);
      fd.append('device_locale', device.device_locale);
      if (clientRequestId) fd.append('client_request_id', clientRequestId);
      return fd;
    };
    const send = () => api('/tasks', { method: 'POST', body: buildForm(), uploadFailureNotice: true });
    try {
      body = await send();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 0) throw e;
      clientLog('upload retry', 'info');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      body = await send();
    }
  } else {
    const payload = { text };
    if (continuesTaskId) payload.continues = continuesTaskId;
    if (steer) payload.steer = steer;
    if (intent) payload.intent = intent;
    if (modelSelect && typeof modelSelect === 'object' && modelSelect.cli) {
      payload.model_select = modelSelect;
    }
    payload.shell = SHELL_VERSION;
    if (feedbackAbout) payload.feedback_about = feedbackAbout;
    if (forkOf) payload.fork_of = forkOf;
    if (forkTitle) payload.fork_title = forkTitle;
    payload.surface = surface;
    payload.device_os = device.device_os;
    payload.device_install = device.device_install;
    payload.device_timezone = device.device_timezone;
    payload.device_locale = device.device_locale;
    if (clientRequestId) payload.client_request_id = clientRequestId;
    body = await api('/tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
  }
  return body;
}

/** A reply into a live conversation lets the ROUTING BRAIN pick queue vs
 *  redirect ('auto' — the client did not pick; the drain asks once per entry,
 *  2026-10-19); into a finished one it is an ordinary follow-up. The default
 *  still never cancels in-flight work on its own (operator decision
 *  2026-10-05, AI-415); an explicit "Redirect now" tap pins interrupt. */
function replySteerMode(conv) {
  return conv && !isTerminal(conv.state) ? 'auto' : undefined;
}

// ---------------------------------------------------------------------------
// Conversation steer/queue (unified routing brain phase B; phase-B spec §5).
// One conversation = one line of work: a reply into running work either
// REDIRECTS it or waits for it. Copy is pinned in the spec's §2.6; the two
// shared strings are pinned to scripts/task_steer.py by steer-queue-ui.test.ts.
// ---------------------------------------------------------------------------

const STEER_WAITING_LABEL = 'Waiting for the current task — next up';
const STEER_NOTICE_QUEUED_INSTEAD = 'Couldn’t interrupt — queued instead';
// Audit §4c-1 (2026-11-13, operator-approved): once "Redirect now" is a true
// kill, the destructive edge gets one confirmation above this age threshold —
// at pick time in steerControls and again at send time in sendComposer.
const STEER_REDIRECT_CONFIRM_MIN_MS = 10 * 60 * 1000;

/** A live conversation whose work is running or about to run — a reply
 *  chooses Redirect vs After-current. awaiting_input is an ANSWER, never a
 *  steer (F14: its wire mode stays replySteerMode's), so no selector. */
function steerableConversation(conv) {
  return !!conv && ['running', 'routed', 'received', 'transcribing'].includes(conv.state);
}

/** U1's tail: the running request's first words (≤60 characters, whole words). */
function workingOnText(conv) {
  const running = ((conv && conv.tasks) || []).find((t) => t.state === 'running');
  // WP-L (2026-11-06): a RUNNING system turn must not leak its machine prompt
  // here either — the trigger-or-label, never turnText (D6).
  const raw = running ? turnRequestLabel(running) : ((conv && (conv.latest_request_text || conv.request_text)) || '');
  const t = String(raw).replace(/\s+/g, ' ').trim();
  return t.length <= 60 ? t : t.slice(0, 60).replace(/\s+\S*$/, '') + '…';
}

/** Ms the conversation's running task has been producing work, or null when
 *  no running task or no work-step progress event exists yet. Anchor: the
 *  FIRST non-steer task.progress event's ts (work actually started); a task
 *  with only steer markers has produced nothing. */
function runningTaskAgeMs(conv, nowMs) {
  const running = ((conv && conv.tasks) || []).find((t) => t.state === 'running');
  if (!running) return null;
  for (const e of running.events || []) {
    if (!e || e.kind !== 'task.progress') continue;
    if (isSteerMarkerEvent(e)) continue;
    if (typeof e.ts !== 'string') continue;
    const t = Date.parse(e.ts);
    if (Number.isNaN(t)) continue;
    return nowMs - t;
  }
  return null;
}

/** U6/U7 — plus the 'auto' arm (2026-10-19): the brain decides, so the sheet
 *  button says plain Send until the operator picks a mode. */
function sendButtonLabel(mode) {
  if (mode === 'queue') return 'Send & queue';
  if (mode === 'interrupt') return 'Send & redirect';
  return 'Send';
}

/** U8–U11 (and today's labels when no steer applies). */
function recordingStopLabels(mode) {
  if (mode === 'queue') return { stop: 'Stop and queue', nudge: 'Tap to stop and queue' };
  if (mode === 'interrupt') return { stop: 'Stop and redirect', nudge: 'Tap to stop and redirect' };
  return { stop: 'Stop and send', nudge: 'Tap to stop and send' };
}

/** The compose-time strip (UI-1): U1 status line + the U2–U5 two-option
 *  control. `choice` is a mutable { mode } holder; onChange(mode) runs after
 *  every switch. Audit §4c-1 (2026-11-13): the status line names how long the
 *  current work has been running once that is a minute or more, and an
 *  interrupt pick over STEER_REDIRECT_CONFIRM_MIN_MS opens the confirm sheet
 *  (a confirmed pick sets choice.confirmed so the send never asks twice). */
function steerControls(conv, choice, onChange) {
  const opts = [
    { mode: 'interrupt', label: 'Redirect now', hint: 'stops the current work and starts yours immediately' },
    { mode: 'queue', label: 'After current finishes', hint: 'starts the moment it\'s done' },
  ];
  const buttons = [];
  for (const o of opts) {
    const b = h('button', {
      class: 'seg-opt', type: 'button', role: 'radio',
      'aria-checked': choice.mode === o.mode ? 'true' : 'false',
      onclick: () => {
        choice.mode = o.mode;
        for (const x of buttons) x.setAttribute('aria-checked', x === b ? 'true' : 'false');
        if (onChange) onChange(choice.mode);
        if (o.mode === 'interrupt') {
          const ageMs = runningTaskAgeMs(conv, Date.now());
          if (ageMs !== null && ageMs >= STEER_REDIRECT_CONFIRM_MIN_MS) {
            openRedirectConfirmSheet(Math.round(ageMs / 60000),
              () => { choice.confirmed = true; },
              () => {
                choice.mode = 'queue';
                choice.confirmed = false;
                for (let i = 0; i < buttons.length; i++) {
                  buttons[i].setAttribute('aria-checked', opts[i].mode === 'queue' ? 'true' : 'false');
                }
                if (onChange) onChange('queue');
              });
          }
        }
      },
    }, h('span', { class: 'seg-label' }, o.label), h('span', { class: 'seg-hint' }, o.hint));
    buttons.push(b);
  }
  const ageMs = runningTaskAgeMs(conv, Date.now());
  const statusText = 'Working on: ' + workingOnText(conv)
    + (ageMs !== null && ageMs >= 60000 ? ' — running ' + Math.round(ageMs / 60000) + ' min' : '');
  return h('div', { class: 'steer-strip' },
    h('div', { class: 'steer-status' }, statusText),
    h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'When should your message run?' }, ...buttons));
}

/** §2.3 WAITING rule, client side: received/routed AND the newest steer
 *  marker (a task.progress payload with steer_outcome or landed) says
 *  queued / queued-instead. */
function isWaitingTask(task) {
  if (!task || (task.state !== 'received' && task.state !== 'routed')) return false;
  const events = task.events || [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const p = e && e.kind === 'task.progress' && e.payload && typeof e.payload === 'object' ? e.payload : null;
    if (!p) continue;
    if (typeof p.steer_outcome === 'string') return p.steer_outcome === 'queued' || p.steer_outcome === 'queued-instead';
    if (p.landed === true) return false;
  }
  return false;
}

/** True for a phase-B marker event (never a work step). */
function isSteerMarkerEvent(e) {
  const p = e && e.payload && typeof e.payload === 'object' ? e.payload : null;
  return !!p && (typeof p.steer_outcome === 'string' || p.landed === true || typeof p.turn_group === 'string');
}

/** U16: the honest notice for a realized outcome; null = nothing to say. */
function steerOutcomeNotice(outcome) {
  return outcome === 'queued-instead' ? STEER_NOTICE_QUEUED_INSTEAD : null;
}

/** U18. */
function queuedCountLabel(n) {
  return Number.isInteger(n) && n > 0 ? n + ' waiting' : null;
}

/** Steers sent this session (new task id → send time); checkSteerOutcomes
 *  raises the honest notice when the outcome marker lands (B-D11).
 *  ACCEPTED (operator decision Q4, §12): the 10-minute prune below is a CLIENT
 *  MEMORY BOUND on this Map — it is NOT a timed release. Nothing here (or
 *  anywhere in B19) releases a held follow-up; only the drain's settlement or the
 *  interrupt control does. A marker that lands after the window is simply never
 *  announced as a toast — the card still carries its own label (U12), and a page
 *  reload starts an empty Map, exactly like today's send notices. */
const pendingSteers = new Map();

function trackSteer(taskId) {
  if (taskId) pendingSteers.set(taskId, Date.now());
}

function checkSteerOutcomes(conv) {
  const now = Date.now();
  for (const [id, at] of pendingSteers) {
    if (now - at > 10 * 60 * 1000) pendingSteers.delete(id);
  }
  for (const task of (conv && conv.tasks) || []) {
    if (!pendingSteers.has(task.task_id)) continue;
    const marker = (task.events || []).find((e) => e && e.kind === 'task.progress' && e.payload && typeof e.payload.steer_outcome === 'string');
    if (!marker) continue;
    pendingSteers.delete(task.task_id);
    const text = steerOutcomeNotice(marker.payload.steer_outcome);
    if (text) showNotice(text);
  }
}

/** S3 can-fail neuter flags (the thread-status.ts/lane-ledger-sync.ts
 *  technique): runtime flags the bundler-less app cannot fold. true ONLY for
 *  the S3 can-fail proofs — the first gates the scheduled-card dispatch in
 *  renderConversationBody, the second the delayed branch in waitingActions.
 *  Shipped value false; never true outside a proof. */
const CANFAIL_S3_SCHEDULED_CARD_NEUTER = false;
const CANFAIL_S3_DELAYED_BRANCH_NEUTER = false;

/** Scheduled-visibility (2026-11-04), client twin of the server's newest-wins
 *  marker scan (taskStatusInputsFor's scheduled scan, ledger.ts): walk each
 *  task's events BACKWARD (newest-LAST on the wire — the isWaitingTask walk is
 *  the precedent); the first scheduled_callback/scheduled_resolved payload per
 *  task decides that task's arm state. A callback arms {label, condition,
 *  nextCheckMs}; a resolved marker clears the task's arm entirely. */
function scheduledArmsFromEvents(conv) {
  const arms = [];
  for (const task of (conv && conv.tasks) || []) {
    const events = task && task.events ? task.events : [];
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      const p = e && e.kind === 'task.progress' && e.payload && typeof e.payload === 'object' ? e.payload : null;
      if (!p) continue;
      if (p.scheduled_resolved) break;
      if (p.scheduled_callback && typeof p.scheduled_callback === 'object') {
        const cb = p.scheduled_callback;
        const parsed = Date.parse(cb.next_check_at);
        arms.push({
          label: typeof cb.label === 'string' && cb.label ? cb.label : 'Scheduled follow-up',
          condition: typeof cb.condition === 'string' && cb.condition ? cb.condition : null,
          nextCheckMs: Number.isFinite(parsed) ? parsed : null,
        });
        break;
      }
    }
  }
  return arms;
}

/** The one conversation-level scheduled card: every armed callback the
 *  conversation's markers still hold (resolved arms are already cleared by
 *  scheduledArmsFromEvents). Reuses the waiting-card shell classes — no new
 *  CSS. An arm overdue past DELAYED_WINDOW_MS reads Delayed instead. */
function scheduledCard(conv) {
  if (CANFAIL_S3_SCHEDULED_CARD_NEUTER) return null;
  const arms = scheduledArmsFromEvents(conv);
  if (arms.length === 0) return null;
  const nowMs = Date.now();
  const rows = [];
  for (const arm of arms) {
    const overdue = arm.nextCheckMs !== null && arm.nextCheckMs + DELAYED_WINDOW_MS < nowMs;
    const lines = [];
    if (overdue) {
      lines.push(h('p', { class: 'meta waiting-label' },
        "Was due to check " + new Date(arm.nextCheckMs).toLocaleString() + " — it hasn't started yet."));
    } else {
      if (arm.nextCheckMs !== null) {
        lines.push(h('p', { class: 'meta waiting-label' }, 'Next check: ' + new Date(arm.nextCheckMs).toLocaleString()));
      }
      if (arm.condition) lines.push(h('p', { class: 'meta waiting-label' }, 'Checks: ' + arm.condition));
    }
    rows.push(h('div', {},
      h('div', { class: 'waiting-card-header' },
        h('span', { class: 'pill waiting-pill' }, overdue ? 'Delayed' : 'Scheduled'),
        h('p', { class: 'meta waiting-label' }, arm.label)),
      ...lines));
  }
  return h('div', { class: 'turn-assistant waiting-turn-card scheduled-card' }, ...rows);
}

/** UI-6: a waiting message's state and its two actions (U12–U14), as ONE
 *  compact line under the message (2026-11-15 operator design review): a
 *  pill that never wraps, at most a few plain words, and two light text
 *  buttons. The running work is already on screen right above, so its title
 *  is NOT repeated here (the old "— behind: <title>" label ran to four lines
 *  and squeezed the pill onto two). Colour carries meaning: a queued message
 *  needs nothing from the operator, so only Delayed keeps the accent.
 *  Release timing stays honest (2026-10-28, vi-6265a925b245): once no sibling
 *  is running/transcribing/awaiting_input the waiting sweep starts this task
 *  within about a minute, so it reads "Starting soon". Scheduled-visibility
 *  (2026-11-04): a stale waiting member with NO live sibling reads Delayed —
 *  the sweep that should have started it failed. STEER_WAITING_LABEL stays as
 *  the python marker-summary twin (task_steer.py) and the card's tooltip.
 *  The start button says "Answer together now" (operator wording pass
 *  2026-12-07): it cancels this prompt AND everything still waiting above it
 *  and answers them in one turn now (POST /tasks/:id/redirect) — with a
 *  confirm naming the count when something is actually waiting above. */
function waitingActions(task, conv) {
  const busy = (conv && conv.tasks || []).some(t => t && t.task_id !== task.task_id && (t.state === 'running' || t.state === 'transcribing' || t.state === 'awaiting_input'));
  const stale = Date.now() - Date.parse(task && task.updated_at) > DELAYED_WINDOW_MS;
  const delayed = !CANFAIL_S3_DELAYED_BRANCH_NEUTER && stale && !busy;
  const blockerGone = !busy;
  const pill = delayed ? 'Delayed' : (blockerGone ? 'Starting soon' : 'Queued');
  const hint = delayed ? 'It hasn\u2019t started.' : null;
  return h('div', {
    class: 'turn-assistant waiting-turn-card waiting-compact' + (delayed ? ' waiting-delayed' : ''),
    title: delayed ? '' : STEER_WAITING_LABEL,
  },
    h('div', { class: 'waiting-card-header' },
      h('span', { class: 'pill waiting-pill' }, pill),
      hint ? h('p', { class: 'meta waiting-label' }, hint) : null,
      h('div', { class: 'waiting-acts' },
        h('button', {
          class: 'waiting-act', type: 'button',
          onclick: () => startWaitingNow(task, conv),
          // Count-aware (operator wording pass, round 2): with messages
          // waiting above this one the tap answers them TOGETHER; with
          // nothing above it is the unchanged single-prompt redirect.
        }, bulkRedirectCount(task, conv) > 0 ? 'Answer together now' : 'Redirect now'),
        h('button', { class: 'waiting-act', type: 'button', onclick: () => cancelWaiting(task) }, 'Cancel'))));
}

/** The messages an "Answer together now" tap would fold: every unresolved
 *  prompt above this one in send order, minus undecided drafts the operator
 *  never sent (followup still new/deciding). Running/transcribing siblings
 *  are never candidates (server twins: routes.ts redirectWaitingHandler,
 *  which also excludes physically live runs — the client cannot see those,
 *  so this count is the tap's best estimate). */
function bulkRedirectCount(task, conv) {
  const tasks = (conv && conv.tasks) || [];
  let above = true;
  let n = 0;
  for (const t of tasks) {
    if (!t) continue;
    if (t.task_id === task.task_id) { above = false; continue; }
    if (!above) continue;
    if (t.state !== 'received' && t.state !== 'routed' && t.state !== 'awaiting_input') continue;
    if (t.followup && (t.followup.state === 'new' || t.followup.state === 'deciding')) continue;
    n += 1;
  }
  return n;
}

async function startWaitingNow(task, conv) {
  const aboveCount = bulkRedirectCount(task, conv);
  const proceed = async () => {
    try {
      const body = await api('/tasks/' + encodeURIComponent(task.task_id) + '/redirect', { method: 'POST' });
      if (body && body.task_id) trackSteer(body.task_id);
      await refreshConversation();
    } catch (e) {
      if (e.status !== 401) {
        // Count-aware (operator wording pass, round 2): the N=0 tap is the
        // unchanged single-prompt redirect and keeps its original wording.
        showNotice((aboveCount > 0 ? 'Could not answer together now: ' : 'Could not start it now: ') + e.message);
      }
    }
  };
  if (aboveCount > 0) {
    // The running-turn sentence is conditional on the client's knowledge
    // (round-2 D): only claim a stop when a running turn is on screen.
    const runningKnown = ((conv && conv.tasks) || []).some((t) => t && t.state === 'running');
    openBulkRedirectConfirmSheet(aboveCount, runningKnown, proceed);
  } else {
    await proceed();
  }
}

async function cancelWaiting(task) {
  try {
    await api('/tasks/' + encodeURIComponent(task.task_id) + '/cancel', { method: 'POST' });
    await refreshConversation();
  } catch (e) {
    if (e.status !== 401) showNotice('Could not stop it: ' + e.message);
  }
}

/** A short tap on a suggest-chip (AI-234): send the chip's label as the reply
 *  outright, no composer — same continuesTaskId/steer path the composer's send
 *  uses. A failure surfaces via the same notice the composer shows;
 *  there is no draft to keep since the text was never editable here. */
async function sendSuggestedReply(label, conv) {
  try {
    const body = await createTask({
      text: label,
      continuesTaskId: conv.latest_task_id,
      steer: replySteerMode(conv),
    });
    await refreshConversation();
    showNotice('Sent.');
    if (body && body.steer_outcome === 'pending') trackSteer(body.task_id);
  } catch (e) {
    if (e.status === 401) showNotice('Session expired — sign in again, then try again.');
    else showNotice('Could not send: ' + e.message);
  }
}

// ---------------------------------------------------------------------------
// Follow-ups v2 (2026-11-15; docs/followups-v2-design.md §7). A message sent
// into a BUSY conversation is one of: Send (the assistant decides), Send after
// (queue), Redirect now (redirect), Ask (a quick side answer), or — while the
// worker waits on a typed question — Answer. The server decides once and
// reports ONE status per message (task.followup); this block renders it: a
// queued message is dimmed with a one-word "Queued" tag on its own line, every
// other state is one short line under the message, an automatic redirect
// counts down with Undo, and an Ask answer sits under its question with a
// marker line in the work log. Tap a follow-up for its options.
// ---------------------------------------------------------------------------

const FU_PENDING_STATES = ['new', 'deciding', 'decided', 'queued', 'redirect_waiting', 'redirecting', 'redirected', 'answering'];

/** v2 is on for this conversation (the server says so on the detail read). */
function followupsOn(conv) {
  return !!conv && conv.followups_v2 === true;
}

/** The conversation has work running — a reply is a follow-up. */
function followupBusy(conv) {
  return !!conv && typeof conv.state === 'string' && conv.state !== '' && !isTerminal(conv.state);
}

/** A follow-up still on its way to the worker (rendered after the work). */
function isPendingFollowup(task) {
  return !!(task && task.followup && FU_PENDING_STATES.includes(task.followup.state));
}

const FU_VERBS = { auto: 'Send', queue: 'Send after', redirect: 'Redirect now', ask: 'Ask', answer: 'Answer' };

/** The split button's verb for a mode (and the recording form of it). */
function intentButtonLabel(intent, recording) {
  const verb = FU_VERBS[intent] || 'Send';
  return recording ? 'Stop and ' + verb.charAt(0).toLowerCase() + verb.slice(1) : verb;
}

/** The worker is waiting on a typed (free-text) answer from the operator —
 *  the only question a message can answer. A choice or form card is answered
 *  on the card itself. */
function waitingOnTypedAnswer(conv) {
  if (!conv || !Array.isArray(conv.tasks)) return false;
  return conv.tasks.some((t) => t && Array.isArray(t.input_requests)
    && t.input_requests.some((r) => r && r.status === 'pending' && r.kind === 'text'));
}

/** The ▾ menu's four choices; Answer replaces Send after while the worker
 *  waits on a typed answer from the operator. */
function followupMenuItems(conv) {
  const waiting = waitingOnTypedAnswer(conv);
  return [
    { intent: 'auto', label: 'Send', hint: 'The assistant works out what you mean' },
    waiting
      ? { intent: 'answer', label: 'Answer', hint: 'Your message becomes the answer to its question' }
      : { intent: 'queue', label: 'Send after', hint: 'Waits until the current work finishes' },
    { intent: 'redirect', label: 'Redirect now', hint: 'Stops it and continues with your change' },
    { intent: 'ask', label: 'Ask', hint: 'Quick answer — the work keeps going' },
  ];
}

/** The ▾ menu over the composer's actions row; onPick(intent) runs on a choice. */
function openIntentMenu(bar, holder, conv, onPick) {
  const existing = bar.querySelector('.fu-menu');
  if (existing) { existing.remove(); return; }
  const items = followupMenuItems(conv);
  const menu = h('div', { class: 'fu-menu', role: 'menu' },
    ...items.map((it) => h('button', {
      class: 'menu-row', type: 'button', role: 'menuitemradio',
      'aria-checked': holder.intent === it.intent ? 'true' : 'false',
      onclick: () => { menu.remove(); onPick(it.intent); },
    }, h('b', {}, it.label), h('span', {}, it.hint))));
  bar.append(menu);
}

const CLI_NAMES = { claude: 'Claude', zclaude: 'Z-Claude', codex: 'Codex', agy: 'Antigravity', devin: 'Devin', kilo: 'Kilo', opencode: 'opencode' };
function cliName(w) { return CLI_NAMES[w] || String(w || ''); }

function clockGlyph() {
  return svgEl('svg', {
    width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, svgEl('circle', { cx: '12', cy: '12', r: '9' }), svgEl('path', { d: 'M12 7v5l3 2' }));
}

/** The one-word tag a queued follow-up carries at the end of its own line. */
function followupQueuedTag() {
  return h('span', { class: 'fu-tag' }, clockGlyph(), 'Queued');
}

function fuLine(tone, word, detail, action) {
  return h('div', { class: 'fu-status ' + tone },
    h('span', { class: 'fu-word' }, word),
    detail ? h('span', { class: 'fu-detail' }, detail) : null,
    action || null);
}

function undoSecondsLeft(untilIso) {
  const ms = Date.parse(untilIso) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.ceil(ms / 1000)) : 0;
}

/** The status line under a follow-up (null = no line: a queued message's tag
 *  says it, and a picked-up After this simply rejoins the turn). */
function followupStatusNodes(task) {
  const f = task.followup;
  if (!f) return [];
  const cont = f.continued_on;
  switch (f.state) {
    case 'new':
    case 'deciding':
      return [fuLine('fu-done', h('span', {}, h('span', { class: 'fu-dot' }), ' Reading…'))];
    case 'decided':
      return f.kind === 'ask' ? [fuLine('fu-ask', '💬 Answering…')] : [fuLine('fu-done', h('span', {}, h('span', { class: 'fu-dot' }), ' Reading…'))];
    case 'answering':
      return [fuLine('fu-ask', '💬 Answering…')];
    case 'queued':
      // Turn parts slice C (2026-11-30): an Ask the reading agent found needs
      // new work waits as After this — say so, with one tap to do it now.
      return f.reason === 'needs work' && f.decided_by !== 'operator'
        ? [fuLine('fu-pending', 'Needs new work', '· waits for the current work',
            h('button', { class: 'fu-act', type: 'button', onclick: (e) => { e.stopPropagation(); followupAction(task, 'redirect_now'); } }, 'Do it now'))]
        : [];
    case 'redirect_waiting': {
      const secs = undoSecondsLeft(f.undo_until);
      const word = h('span', { class: 'fu-word', dataset: { undoUntil: f.undo_until || '' } }, secs > 0 ? '↪ Redirecting in ' + secs + ' s' : '↪ Redirecting…');
      const bar = h('i', { dataset: { undoUntil: f.undo_until || '', undoTotal: String(Math.max(secs * 1000, 10000)) } });
      return [
        h('div', { class: 'fu-status fu-pending' }, word,
          h('button', { class: 'fu-act', type: 'button', onclick: (e) => { e.stopPropagation(); followupAction(task, 'undo'); } }, 'Undo')),
        h('div', { class: 'fu-countrow' },
          h('div', { class: 'fu-count' }, bar),
          f.decided_by !== 'operator' && f.reason ? h('span', { class: 'fu-why-cap' }, f.reason) : null),
      ];
    }
    case 'redirecting':
      return [fuLine('fu-pending', '↪ Redirecting…', '· stopping the current step')];
    case 'redirected':
      return [fuLine('fu-done', '↪ Redirected', cont ? '· ' + cliName(cont.to) + ' continues from ' + cliName(cont.from) + "'s session" : '· being applied now')];
    case 'picked_up':
      return f.kind === 'redirect'
        ? [fuLine('fu-done', '↪ Redirected', cont ? '· ' + cliName(cont.to) + ' continues from ' + cliName(cont.from) + "'s session" : null)]
        : [];
    case 'answered_input':
      return [fuLine('fu-done', '✓ Sent as your answer')];
    case 'covered':
      return [fuLine('fu-done', '✓ Answered with the reply above')];
    case 'removed':
      return [fuLine('fu-done', 'Removed')];
    case 'failed':
      // A message that could not be understood (no transcript) has nothing to
      // retry — say why instead; anything decided can be retried.
      return [fuLine('fu-pending', "Couldn't deliver", f.last_error ? '· ' + f.last_error : null,
        f.kind ? h('button', { class: 'fu-act', type: 'button', onclick: (e) => { e.stopPropagation(); followupAction(task, 'retry'); } }, 'Retry') : null)];
    default:
      return [];
  }
}

/** Live countdowns: every redirect window on screen ticks without a re-render. */
function tickUndoCountdowns() {
  for (const el of document.querySelectorAll('.fu-word[data-undo-until]')) {
    const secs = undoSecondsLeft(el.dataset.undoUntil);
    const text = secs > 0 ? '↪ Redirecting in ' + secs + ' s' : '↪ Redirecting…';
    if (el.textContent !== text) el.textContent = text;
  }
  for (const el of document.querySelectorAll('.fu-count i[data-undo-until]')) {
    const left = Date.parse(el.dataset.undoUntil) - Date.now();
    const total = Number(el.dataset.undoTotal) || 10000;
    el.style.width = Math.max(0, Math.min(100, (left / total) * 100)).toFixed(1) + '%';
  }
}
if (typeof window !== 'undefined' && typeof window.setInterval === 'function' && typeof document !== 'undefined') {
  const undoTimer = window.setInterval(tickUndoCountdowns, 250);
  // Never hold a non-browser host (a test sandbox) open for a UI tick.
  if (undoTimer && typeof undoTimer.unref === 'function') undoTimer.unref();
}

const FU_ERRORS = {
  'already picked up': 'It has already gone to the worker.',
  'already redirected': 'Too late to undo — it has already redirected.',
  'nothing to undo': 'Nothing to undo.',
  'changed meanwhile': 'It changed meanwhile — showing the latest.',
};

/** One operator tap on a follow-up: idempotent by a fresh action id.
 *  Resolves true when the server accepted it. */
async function followupAction(task, action, extra, opts) {
  const actionId = newClientRequestId() || ('a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
  let ok = false;
  try {
    await api('/followups/' + encodeURIComponent(task.task_id) + '/actions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ action_id: actionId, action }, extra || {})),
    });
    ok = true;
  } catch (e) {
    if (e.status !== 401) showNotice(FU_ERRORS[e.serverError] || ('Could not do that: ' + e.message));
  }
  if (!(opts && opts.noRefresh)) await refreshConversation();
  return ok;
}

/** Who decided, in plain words (the options sheet's first line). */
function followupWhyText(f) {
  if (!f) return '';
  if (f.decided_by === 'operator') return 'You chose this.';
  if (f.decided_by === 'fallback') return 'The assistant was unavailable, so it waits for the current work.';
  if (f.decided_by === 'brain' && f.reason) return 'The assistant decided: “' + f.reason + '”.';
  return '';
}

/** Tap a follow-up: its options (only the ones its state allows). */
function openFollowupSheet(task, conv) {
  const f = task.followup;
  if (!f) return;
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  const closeThen = (fn) => () => { closeSheet(); fn(); };
  const rows = [];
  const row = (label, fn) => rows.push(h('button', { class: 'menu-row', type: 'button', onclick: closeThen(fn) }, h('span', {}, label)));
  if (f.state === 'redirect_waiting') row('Undo — send after the current work instead', () => followupAction(task, 'undo'));
  if (['queued', 'redirect_waiting', 'decided'].includes(f.state)) row('Redirect now', () => followupAction(task, 'redirect_now'));
  if (['queued', 'redirect_waiting', 'decided'].includes(f.state) && f.kind !== 'ask') row('Ask instead — quick answer, work keeps going', () => followupAction(task, 'make', { to: 'ask' }));
  if (['queued', 'redirect_waiting'].includes(f.state)) row('Edit', () => openFollowupEditSheet(task));
  // (Editing a correction still counting down first holds it — see
  // openFollowupEditSheet — so the old words never go out mid-edit.)
  if (['new', 'deciding', 'decided', 'queued', 'redirect_waiting'].includes(f.state)) row('Remove', () => followupAction(task, 'remove'));
  if (f.state === 'failed' && f.kind) row('Retry', () => followupAction(task, 'retry'));
  if (f.state === 'answered') row('Ask the worker instead', () => followupAction(task, 'make', { to: 'queue' }));
  rows.push(h('button', {
    class: 'menu-row', type: 'button',
    onclick: closeThen(() => openFeedbackSheet({ about: task.task_id, title: turnRequestLabel(task) })),
  }, flagIcon(18, 'currentColor'), h('span', {}, 'Give feedback')));
  const why = followupWhyText(f);
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Message options', tabindex: '-1',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Your message')),
    why ? h('p', { class: 'meta fu-sheet-why' }, why) : null,
    h('div', { class: 'menu-rows' }, ...rows));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
}

/** The turn's timeline sheet (2026-12-06 turn-timing slice 2): the whole
 *  story on one card — asked, queued, routed, work started, each part as it
 *  landed, replied. Same bottom-sheet chrome as the other sheets; a turn
 *  with no parsable stamps never reaches here (the timing line is the only
 *  way in, and it does not render without a readout). */
function openTimingSheet(task, conv) {
  const rows = timingSheetRows(task, turnTiming(task));
  if (!rows || rows.length === 0) return;
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet timing-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Turn timeline', tabindex: '-1',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Turn timeline')),
    h('div', { class: 'timing-rows' }, ...rows.map((r) => h('div', { class: 'timing-row' },
      h('span', { class: 'timing-label' }, r.label),
      h('span', { class: 'timing-stamp' }, r.stamp),
      r.gap ? h('span', { class: 'timing-gap' }, '+' + r.gap) : null))));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  sheetEl.focus();
}

/** Edit a waiting follow-up's words in place. A correction still counting
 *  down is held first (undo → After this), so the old words never go out
 *  while the operator types; Save (or Cancel) then redirects with the words
 *  on screen — the operator had asked for a redirect, so it stays one. */
function openFollowupEditSheet(task) {
  const wasCountingDown = !!(task.followup && task.followup.state === 'redirect_waiting');
  if (wasCountingDown) {
    followupAction(task, 'undo', null, { noRefresh: true }).then((held) => {
      if (!held) { closeSheet(); refreshConversation(); }
    });
  }
  const finish = async (text) => {
    if (text) await followupAction(task, 'edit', { text }, { noRefresh: wasCountingDown });
    if (wasCountingDown) await followupAction(task, 'redirect_now');
  };
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  const field = h('textarea', { class: 'field', rows: '3', 'aria-label': 'Your message' });
  field.value = String(task.request_text || '');
  const cancel = () => { closeSheet(); if (wasCountingDown) finish(''); };
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', cancel);
  sheetEl = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Edit message', tabindex: '-1' },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Edit message')),
    field,
    h('div', { class: 'act-row' },
      h('button', { class: 'act act-quiet', type: 'button', onclick: cancel }, 'Cancel'),
      h('button', {
        class: 'act act-primary', type: 'button',
        onclick: () => {
          const text = field.value.trim();
          if (!text) return;
          closeSheet();
          finish(text);
        },
      }, wasCountingDown ? 'Save and redirect' : 'Save')));
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  field.focus();
}

/** An Ask answered: the question (said line) with its answer right under it,
 *  and the source; an acknowledgement gets only "✓ Seen". */
function followupAskBlock(line, conv) {
  const f = line.followup || {};
  const said = h('div', { class: 'turn-said' },
    sourceMark({ source: line.source || 'text' }, 14, 'currentColor', 4, 'tone-dim'),
    h('div', { class: 'said' }, String(line.question || '')));
  const fakeTask = { task_id: line.task_id, request_text: line.question, followup: Object.assign({}, f, { state: 'answered' }) };
  said.addEventListener('click', () => {
    if (suppressClickOnce) { suppressClickOnce = false; return; }
    openFollowupSheet(fakeTask, conv);
  });
  if (f.answer && f.answer.ack) {
    return h('div', { class: 'fu-msg', id: 'fu-ask-' + line.task_id }, said, fuLine('fu-done', '✓ Seen'));
  }
  const source = (f.answer && f.answer.source) || 'From the progress log';
  return h('div', { class: 'fu-msg', id: 'fu-ask-' + line.task_id }, said,
    h('div', { class: 'fu-answer' },
      h('p', {}, plainGlanceText(String(line.answer || '')).replace(/\s*\n+\s*/g, ' ').trim()),
      h('span', { class: 'meta' }, 'Quick answer · ' + source.replace(/^From /, 'from ') + ' · the work kept going')));
}

/** The work-log marker of an Ask: one line at the moment it was asked, tap
 *  scrolls to the answer under the question. */
function followupAskMarker(turnTaskId, line) {
  const at = String(line.at || '');
  const q = plainGlanceText(String(line.question || '')).replace(/\s+/g, ' ').trim();
  const short = q.length > 70 ? q.slice(0, 70).replace(/\s+\S*$/, '') + '…' : q;
  return h('div', {
    class: 'work-line fu-mark', role: 'button', tabindex: '0',
    onclick: () => {
      const el = document.getElementById('fu-ask-' + line.task_id);
      if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('fu-flash'); setTimeout(() => el.classList.remove('fu-flash'), 1600); }
    },
  },
    h('div', { class: 'work-line-head' },
      h('span', { class: 'work-line-text' }, h('span', { class: 'fu-glyph' }, '💬'), ' You asked: “' + short + '” ↓'),
      h('span', { class: 'work-line-time', title: at }, at ? relativeTime(at) : '')));
}

/** The work-log marker of a redirect that stopped this turn. */
function followupRedirectMarker(mark) {
  const at = String(mark.at || '');
  const cont = mark.continued_on;
  const text = cont && cont.from && cont.to && cont.from !== cont.to
    ? 'Redirected by you — ' + cliName(cont.to) + ' continues from ' + cliName(cont.from) + "'s session"
    : 'Redirected by you — continuing the same session with your change';
  return h('div', { class: 'work-line fu-mark fu-redir' },
    h('div', { class: 'work-line-head' },
      h('span', { class: 'work-line-text' }, h('span', { class: 'fu-glyph' }, '↪'), ' ' + text),
      h('span', { class: 'work-line-time', title: at }, at ? relativeTime(at) : '')));
}

/** Turn parts (2026-11-30): one container of a turn's answer parts, a sibling
 *  of the final .turn-assistant. Open parts in publication order; folded
 *  worker parts sit behind ONE "Shared earlier in this turn" disclosure whose
 *  open state survives re-renders (state.expanded key `<task_id>:parts`). */
function turnPartsBlock(task, conv, parts) {
  const kids = parts.filter((p) => !p.folded).map((p) => turnPartNode(task, conv, p));
  const folded = parts.filter((p) => p.folded);
  if (folded.length) {
    const key = task.task_id + ':parts';
    const isOpen = state.expanded.has(key);
    const body = h('div', { class: 'turn-parts-folded-body', hidden: !isOpen },
      ...folded.map((p) => turnPartNode(task, conv, p)));
    const toggle = h('button', {
      class: 'work', type: 'button', 'aria-expanded': isOpen ? 'true' : 'false',
      onclick: () => {
        const nowOpen = !state.expanded.has(key);
        if (nowOpen) state.expanded.add(key); else state.expanded.delete(key);
        toggle.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
        body.hidden = !nowOpen;
      },
    }, chevron(12, 'currentColor', 'M9 6l6 6-6 6', 'work-chevron tone-faint'),
       h('span', { class: 'meta' }, 'Shared earlier in this turn · ' + folded.length));
    kids.push(h('div', { class: 'turn-parts-folded' }, toggle, body));
  }
  return h('div', { class: 'turn-assistant turn-parts' }, ...kids);
}

/** Turn parts: one part. An Ask answer = the question as a quiet lead-in (tap:
 *  the message's options, as before), the answer through the normal renderer,
 *  a source line; a worker part = its title, then its text. */
function turnPartNode(task, conv, part) {
  const kids = [];
  if (part.origin === 'ask') {
    // Framed card (quick-answer-card-ui-fix): the question row = a violet
    // "You asked" label (opens the message's options when a followup exists)
    // then the question in quotes, cut at a word boundary; tap the question to
    // expand it to the full text. Styling lives in styles.css only.
    const q = glanceCutQuestion(part.question);
    const qText = (txt) => '\u201c' + txt + '\u201d';
    const qSpan = h('span', { class: 'question' }, qText(q.shown));
    if (q.cut) {
      let qOpen = false;
      qSpan.addEventListener('click', () => {
        qOpen = !qOpen;
        qSpan.replaceChildren(document.createTextNode(qText(qOpen ? q.full : q.shown)));
      });
    }
    const label = h('span', { class: 'label' }, 'You asked');
    const lead = h('div', { class: 'ask-card-q part-lead' }, label, qSpan);
    const line = (Array.isArray(task.glance_lines) ? task.glance_lines : []).find((l) => l && l.task_id === part.ask_task_id);
    if (line && line.followup) {
      const fakeTask = { task_id: line.task_id, request_text: line.question, followup: Object.assign({}, line.followup, { state: 'answered' }) };
      label.addEventListener('click', () => {
        if (suppressClickOnce) { suppressClickOnce = false; return; }
        openFollowupSheet(fakeTask, conv);
      });
    }
    kids.push(lead);
    kids.push(h('div', { class: 'ask-card-rule' }));
  } else if (typeof part.title === 'string' && part.title.trim()) {
    kids.push(h('p', { class: 'answer answer-heading' }, h('strong', null, part.title.trim())));
  }

  // Turn timing (2026-12-06): the part's arrival line sits directly under the
  // part's lead-in or title. An Ask keeps its foot line below, untouched.
  const partTiming = partTimingLabel(part, turnTiming(task));
  if (partTiming) kids.push(h('p', { class: 'meta part-timing', title: String(part.at || '') }, partTiming));

  kids.push(...renderAnswerNodes(stripProducerLogLines(part.text), task.task_id));

  if (part.origin === 'ask') {
    const source = typeof part.source_line === 'string' && part.source_line.trim() ? part.source_line.trim() : 'From the progress log';
    kids.push(h('p', { class: 'meta part-source ask-card-foot' }, 'Quick answer · ' + source.replace(/^From /, 'from ') + (part.after_final ? '' : ' · the work kept going')));
  }

  return h('div', { class: 'turn-part' + (part.origin === 'ask' ? ' ask-card' : ''), id: 'part-' + part.id }, ...kids);
}

/** Turn parts: a part's ONE work-log line at the moment it was first shared;
 *  tap scrolls to the part in the answer region. */
function turnPartMarker(part) {
  const at = String(part.at || '');
  const short = partRowText(part);
  const label = part.origin === 'ask' ? ' You asked: “' + short + '” ↓' : ' Shared: ' + short + ' ↓';
  return h('div', {
    class: 'work-line fu-mark', role: 'button', tabindex: '0',
    onclick: () => {
      const el = document.getElementById('part-' + part.id);
      if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('fu-flash'); setTimeout(() => el.classList.remove('fu-flash'), 1600); }
    },
  },
    h('div', { class: 'work-line-head' },
      h('span', { class: 'work-line-text' }, h('span', { class: 'fu-glyph' }, part.origin === 'ask' ? '💬' : '📌'), label),
      h('span', { class: 'work-line-time', title: at }, at ? relativeTime(at) : '')));
}

/** Turn parts: an acknowledgement ("thanks") as ONE work-log line. */
function followupAckLine(line) {
  const at = String(line.at || '');
  const plain = plainGlanceText(String(line.question || '')).replace(/\s+/g, ' ').trim();
  const short = plain.length > 70 ? plain.slice(0, 70).replace(/\s+\S*$/, '') + '…' : plain;
  return h('div', { class: 'work-line fu-mark fu-ack' },
    h('div', { class: 'work-line-head' },
      h('span', { class: 'work-line-text' }, h('span', { class: 'fu-glyph' }, '💬'), ' “' + short + '” · ✓ Seen'),
      h('span', { class: 'work-line-time', title: at }, at ? relativeTime(at) : '')));
}

// ---------------------------------------------------------------------------
// Auto-navigate (E18, WP-5 §9, implemented exactly)
// ---------------------------------------------------------------------------

/**
 * WP-5 §9: after a recording is sent, wait for ROUTING to settle, then open
 * the conversation. Never navigate on the create response's conversation_id:
 * a plain new recording starts self-rooted and the routing worker may merge it
 * into an existing conversation with --continues. The conversation_id that
 * matters is the one on the task AFTER routing.
 */
async function pollRoute() {
  const pending = state.awaitRoute;
  if (!pending) return;
  if (Date.now() - pending.startedAt > ROUTE_WAIT_MS) {
    state.awaitRoute = null;
    showNotice('Still finding a home for that one — it stays at the top of your list until it is placed.');
    return;
  }
  let task;
  try {
    const body = await api('/tasks/' + encodeURIComponent(pending.taskId));
    task = body.task;
  } catch { return; } // transient; the next tick retries inside the 90 s cap
  if (!task || state.awaitRoute !== pending) return;
  if (task.state === 'received' || task.state === 'transcribing') return;
  state.awaitRoute = null;
  navigate('conversation', task.conversation_id);
}

// ---------------------------------------------------------------------------
// The composer (2026-10-24) — ONE compose surface for every entry point.
// ---------------------------------------------------------------------------

// The open composer's DOM handles. Kept OUTSIDE state.composer because they are
// view objects, not data: state.composer survives a re-render, these do not.
let composerUi = null;

/** Cursor's paste rule: a paste that is ONE line and at most this many
 *  characters lands in the field like typing; anything bigger becomes a pill. */
const COMPOSER_PASTE_INLINE_MAX = 120;

/** True when a paste should stay plain text in the field (single line, short). */
function composerPasteIsInline(text) {
  const t = String(text || '').trim();
  return !/[\r\n]/.test(t) && t.length <= COMPOSER_PASTE_INLINE_MAX;
}

/** "N lines" for two or more lines, else "N chars"; 1.2k style from 1000. */
function composerCountHint(text) {
  const t = String(text || '').trim();
  const lines = t.split(/\r?\n/).length;
  const n = lines >= 2 ? lines : t.length;
  const word = lines >= 2 ? ' lines' : ' chars';
  return (n >= 1000 ? (Math.round(n / 100) / 10) + 'k' : String(n)) + word;
}

/** Two or more lines and any code token: the pill says "Pasted code". */
function composerLooksLikeCode(text) {
  const t = String(text || '').trim();
  if (t.split(/\r?\n/).length < 2) return false;
  return /[{};]|=>|\b(?:def|function|const|import)\b/.test(t);
}

/** A "text lines" glyph — the pasted-text pill's icon. */
function textLinesIcon(size, tone) {
  return strokeIcon(size, tone, ['M4 7h16', 'M4 12h16', 'M4 17h10']);
}

/** What a staged text or quote part shows as a pill: its label and its muted
 *  hint. A paste is "Pasted text" / "Pasted code"; a typed note leads with its
 *  first words; a quote is "Note" with the note's first words. */
function composerPartInfo(item) {
  const flat = String(item.text || '').replace(/\s+/g, ' ').trim();
  const head = flat.length > 24 ? flat.slice(0, 24).trimEnd() + '…' : flat;
  if (item.kind === 'quote') return { label: 'Note', hint: head };
  if (item.pasted) {
    return { label: composerLooksLikeCode(item.text) ? 'Pasted code' : 'Pasted text', hint: composerCountHint(item.text) };
  }
  return { label: head, hint: composerCountHint(item.text) };
}

/** A note as a block quote: a lead line, then every line prefixed "> ". */
function composerQuoteText(text) {
  return 'Quoted note:\n' + String(text || '').split(/\r?\n/).map((l) => '> ' + l).join('\n');
}

/**
 * The caption a composer message sends: parts in staged order, each voice take
 * replaced by its slot line — task_transcribe.py fills that line with the
 * take's own transcript, so several takes stay in order instead of being glued
 * into one paragraph. A quoted note is a block quote. The uncommitted field
 * text goes last. Nothing typed and nothing staged → undefined, which leaves a
 * voice-only task on the server's '(voice recording)' placeholder.
 */
function composerPartsText(items, fieldText) {
  const parts = [];
  let takeNo = 0;
  for (const item of items || []) {
    if (item.kind === 'text') parts.push(item.text);
    else if (item.kind === 'quote') parts.push(composerQuoteText(item.text));
    else if (item.kind === 'voice') {
      takeNo += 1;
      parts.push(ANN_VOICE_SLOT_PREFIX + annOrdinalWord(takeNo) + ANN_VOICE_SLOT_SUFFIX);
    }
  }
  if (fieldText) parts.push(fieldText);
  return parts.join('\n\n') || undefined;
}

/**
 * The composer's steer control: one tap-to-cycle chip (auto ⇄ redirect now ⇄
 * after current) whose label names the CURRENT outcome. `holder` is the mutable
 * { steer, steerPicked } object the send path reads — never a local copy, so a
 * cycle made while recording still reaches the send.
 */
function composerSteerChip(holder, onChange) {
  const word = (m) => (m === 'interrupt' ? 'Redirect now' : m === 'queue' ? 'After current' : 'Auto');
  const label = h('span', { class: 'cap-bar-steer-mode' }, word(holder.steer));
  const chip = h('button', {
    class: 'cap-bar-steer', type: 'button',
    'aria-label': 'Steering: ' + label.textContent + ' — tap to switch',
    title: 'Send after the current task, or redirect it now',
    onclick: () => {
      const next = holder.steer === 'auto' ? 'interrupt'
        : holder.steer === 'interrupt' ? 'queue' : 'auto';
      holder.steer = next;
      holder.steerPicked = true;
      label.textContent = word(next);
      chip.setAttribute('aria-label', 'Steering: ' + label.textContent + ' — tap to switch');
      if (onChange) onChange(next);
    },
  }, label, h('span', { class: 'cap-bar-steer-glyph', 'aria-hidden': 'true' }, '⇄'));
  return chip;
}

/**
 * The conversation's pinned model pick as one label (operator model select,
 * 2026-11-13): 'Auto', or the pinned prefix joined with the middle dot —
 * cli / cli · model / cli · model · effort — in display labels
 * (plainWorkerLabel / modelDisplay), never raw tokens. Tolerant: a pick
 * without a cli (the endpoint never writes one) reads Auto.
 */
function manualSelectChipLabel(sel) {
  if (!sel || typeof sel !== 'object' || !sel.cli) return 'Auto';
  const parts = [plainWorkerLabel(sel.cli)];
  if (sel.model) {
    const disp = modelDisplay(sel.cli, splitModelEffort(sel.cli, sel.model).model);
    parts.push(disp.name || sel.model);
  }
  if (sel.effort) parts.push(String(sel.effort));
  return parts.join(' · ');
}

// The ONE in-flight conversation-default clear (the Auto-over-standing-default
// PUT, the UI's only write through the /model-select endpoint). Set by the
// sheet's write path, consumed by the send path (WP3c, 2026-12-07).
let pendingModelSelectClear = null;

/** The held pick THIS send rides (WP3c): the reply hold or the creation
 *  hold — exactly one can be armed at a time. Null when nothing is armed. */
function composerHeldPick(composer) {
  return composer.promptSelect || composer.creationSelect;
}

/** The one-shot clear (WP3c): the pick rode a successful send, both hold
 *  slots drop. Never called on a failed send — the pick survives and rides
 *  the retry. */
function clearComposerHeldPick(composer) {
  composer.promptSelect = null;
  composer.creationSelect = null;
}

/** The send path's gate on the in-flight default clear (WP3c, 2026-12-07):
 *  a send tapped while the Auto-over-standing-default PUT is still in flight
 *  (sheet dismissed mid-PUT) WAITS here, so the task can never be created
 *  under the old default. Resolves null when nothing is pending, the clear
 *  succeeded, or the session layer owns the failure (401); resolves the
 *  plain failure notice text when the clear failed — the caller surfaces it
 *  and the send proceeds either way. The marker is consumed on the read. */
async function awaitModelSelectClear() {
  if (!pendingModelSelectClear) return null;
  const notice = await pendingModelSelectClear;
  pendingModelSelectClear = null;
  return notice;
}

/**
 * The composer's model chip (operator model select, 2026-11-13; TURN-SCOPED
 * per the operator ruling 2026-12-07): shows what the NEXT send will use and
 * opens the cascade sheet on tap. `holder` is the mutable composer object —
 * the chip repaints from the sheet's onPicked hook, never a local copy.
 * onChange fires after every pick (the composer's repaint hook).
 *
 * The pick is held ONE-SHOT on the composer and rides the next send's POST
 * /tasks `model_select` field (SPEC §2.3); the composer clears it after the
 * send. A NEW conversation holds it on creationSelect; an existing one holds
 * it on promptSelect (the per-prompt slot) — the conversation default is
 * never written by the UI. With nothing armed the label falls back to the
 * conversation's standing default (conversation_meta.manual_select, from an
 * older build or the API), so it always names what the next turn will use.
 */
function composerModelChip(holder, onChange) {
  const conv = holder.conv || null;
  const creation = !(conv && conv.conversation_id);
  const current = () => (creation ? holder.creationSelect
    : (holder.promptSelect || (conv && conv.manual_select)));
  const label = h('span', { class: 'composer-model-chip-label' },
    manualSelectChipLabel(current()));
  const paint = (sel) => {
    label.textContent = manualSelectChipLabel(sel);
    chip.setAttribute('aria-label', 'Model for this message: ' + label.textContent + ' — tap to change');
  };
  const chip = h('button', {
    class: 'composer-model-chip cap-bar-steer', type: 'button',
    'aria-label': 'Model for this message: ' + label.textContent + ' — tap to change',
    title: 'Model for this message',
    onclick: () => {
      // The slot's value when THIS sheet opened: a late resolution from an
      // in-flight default clear (Auto over a standing default, sheet dismissed
      // mid-PUT — WP3c 2026-12-07) applies its null only when the slot still
      // holds what it held then, so a pick armed through a later sheet
      // survives the stale clear.
      const heldAtOpen = creation ? holder.creationSelect : holder.promptSelect;
      openModelSelectSheet(conv, {
        currentSel: current(),
        onPicked: (sel) => {
          if (sel === null
            && heldAtOpen !== (creation ? holder.creationSelect : holder.promptSelect)) return;
          if (creation) holder.creationSelect = sel;
          else holder.promptSelect = sel;
          paint(sel);
          if (onChange) onChange(sel);
        },
      });
    },
  }, label);
  return chip;
}

/**
 * ONE compose surface for every way of starting a message (operator, 2026-10-24:
 * the mic opened a compact bar while keyboard/photo/file still opened a big
 * sheet). The composer is the cap-bar idiom extended with an ordered parts row,
 * a text field and a separate Send: a floating bar above the footer, NO scrim,
 * NO body lock, NO focus trap — the page behind stays readable and scrollable.
 *
 * A message is an ordered list of PARTS: voice takes, typed notes, files. The
 * text still in the field is the last, uncommitted note; "+" commits it so more
 * parts can follow it in order. Send assembles the list once.
 *
 * opts:
 *   conv            the conversation being continued (reply context), else null
 *   continuesTaskId the task the send continues
 *   steer           the steer default (replySteerMode(conv) at every call site)
 *   feedback        { about, title } — a feedback capture, never a reply
 *   fork            { about, title } — a fork of another conversation: a NEW conversation, never a reply
 *   files           File[] to pre-stage (the feedback sheet's "Record instead")
 *   prefill         text to put in the field (a suggested chip's long-press)
 *   picker          'media' | 'files' — open that picker in the same gesture
 *   record          true = start a recording immediately (a mic entry point)
 *   quotes          note objects ({ id, text }) to stage as quote pills —
 *                   "Quote in a new message" from the Notes read view
 */
function openComposer(opts) {
  const o = opts || {};
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  const isReply = !!o.conv;
  const fb = o.feedback || null;
  const fk = o.fork || null;
  const capture = !!(fb || fk);
  const steerable = !capture && isReply && steerableConversation(o.conv);
  // Follow-ups v2: into busy work the send button names what will happen and
  // a ▾ beside it picks how (Send / Send after / Redirect now / Ask).
  const fuMode = !capture && isReply && followupsOn(o.conv) && followupBusy(o.conv);
  const continuesTaskId = o.continuesTaskId || (!capture && isReply && o.conv ? o.conv.latest_task_id : undefined);
  const composer = {
    conv: o.conv || null,
    continuesTaskId,
    feedback: fb,
    fork: fk,
    items: [],
    // prompt-model-steering WP3 (SPEC §2.3; turn-scoped, operator ruling
    // 2026-12-07): the model pick HELD for the NEXT send — promptSelect on a
    // reply, creationSelect on a new conversation's first send. One-shot:
    // the send reads it into the POST /tasks `model_select` field and
    // clears both slots after success.
    promptSelect: null,
    creationSelect: null,
    steer: steerable ? (o.steer || replySteerMode(o.conv)) : undefined,
    intent: fuMode ? 'auto' : undefined,
    steerPicked: false,
    confirmed: false, // audit c-1: a sheet-confirmed interrupt pick is not asked twice at send
    sendAfterStop: false,
  };
  for (const n of Array.isArray(o.quotes) ? o.quotes : []) {
    if (n && n.id && String(n.text || '').trim() && !composer.items.some((it) => it.kind === 'quote' && it.noteId === n.id)) composer.items.push({ kind: 'quote', noteId: n.id, text: String(n.text) });
  }
  state.composer = composer;

  const pillChildren = [h('span', { class: 'pill' },
    fk ? 'Fork' : fb ? 'Feedback' : (isReply ? 'Reply' : 'New conversation'))];
  // What the message is about / goes into (2026-11-15 design review): never a
  // squeezed "into “Mi…”" crammed between the pill row's chips. When the
  // target conversation is already on screen (its title heads the page), the
  // Reply pill says enough — nothing is repeated. Anywhere else (a reply from
  // the list, a feedback capture) the full name gets its own line under the
  // pill row, wrapping to at most two lines instead of being cut.
  const replyTargetOnScreen = isReply && !capture && state.view === 'conversation'
    && String(state.conversationId || '') === String((o.conv && o.conv.conversation_id) || '');
  let targetLine = null;
  if (fb || fk) {
    targetLine = h('p', { class: 'cap-bar-target clamp2' }, (fk ? 'Fork of: ' : 'About: ') + String((fk || fb).title || '').trim());
  } else if (isReply && !replyTargetOnScreen) {
    targetLine = h('p', { class: 'cap-bar-target clamp2' }, 'Replying to: ' + String(conversationLines(o.conv).title || '').trim());
  }

  // --- the parts row ------------------------------------------------------
  const itemsRow = h('div', { class: 'composer-items', 'aria-label': 'Parts of your message' });
  const nudge = h('span', { class: 'cap-bar-nudge composer-nudge', id: 'sheet-nudge', hidden: true });
  // The live take rides the parts row as its newest chip: the timer is the
  // honest feedback (a static waveform during a recording is a lie) and its ✕
  // discards the take.
  const takeTimer = h('span', { class: 'timer', id: 'sheet-timer' }, '0:00');
  const takeChip = h('span', { class: 'composer-chip composer-pill composer-chip-voice', hidden: true },
    micMark(14, 'currentColor', 0),
    h('span', { class: 'composer-chip-name composer-pill-label' }, 'Recording'),
    takeTimer,
    h('button', {
      class: 'attach-chip-remove composer-pill-x', type: 'button',
      'aria-label': 'Discard the recording', title: 'Discard',
      onclick: () => { if (state.capture) stopCapture(true); },
    }, crossIcon(12, 'currentColor')));

  function removeItem(i) {
    composer.items.splice(i, 1);
    renderItems();
  }

  /** One staged part, in staged order, as a compact Cursor-style pill: a
   *  leading glyph, a label, a muted hint, a ✕. Voice: tapping plays the take
   *  back. Text: a paste is "Pasted text" / "Pasted code", a typed note leads
   *  with its first words; tapping previews the full text (Edit lives inside
   *  the preview). Quote: a note, view-only preview. File: the same
   *  glyph/name/size idiom as a turn's attachments. */
  function pillX(label, onclick) {
    return h('button', {
      class: 'attach-chip-remove composer-pill-x', type: 'button',
      'aria-label': label, title: 'Remove', onclick,
    }, crossIcon(12, 'currentColor'));
  }
  function partChip(item, i) {
    if (item.kind === 'voice') {
      return h('span', { class: 'composer-chip composer-pill composer-chip-voice' },
        h('button', {
          class: 'composer-chip-body', type: 'button',
          'aria-label': 'Play this recording', title: 'Play this recording',
          onclick: () => {
            if (takePreviewAudio) {
              stopTakePreview();
            } else {
              // ONE object URL, recorded on the element so stopTakePreview
              // revokes the live one (two createObjectURL calls leak one).
              const url = URL.createObjectURL(item.blob);
              takePreviewAudio = new Audio(url);
              takePreviewAudio.dataset.url = url;
              takePreviewAudio.play().catch(() => showNotice('Could not play this recording — try again.'));
              takePreviewAudio.addEventListener('ended', stopTakePreview);
            }
          },
        }, playIcon(14, 'currentColor'),
        h('span', { class: 'composer-pill-label' }, 'Voice note'),
        h('span', { class: 'composer-pill-hint' }, annFmtSecs(item.secs))),
        pillX('Remove this recording', () => { stopTakePreview(); removeItem(i); }));
    }
    if (item.kind === 'text') {
      const info = composerPartInfo(item);
      return h('span', { class: 'composer-chip composer-pill composer-chip-text' },
        h('button', {
          class: 'composer-chip-body', type: 'button',
          'aria-label': 'Preview this text', title: 'Preview this text',
          onclick: () => openTextPreview(item, () => {
            // Edit action: load into field and remove the part
            field.value = (field.value.trim() ? field.value.replace(/\s+$/, '') + '\n\n' : '') + item.text;
            composer.items.splice(i, 1);
            renderItems();
            syncField();
            field.focus();
          }),
        }, textLinesIcon(14, 'currentColor'),
        h('span', { class: 'composer-pill-label' }, info.label),
        h('span', { class: 'composer-pill-hint' }, info.hint)),
        pillX('Remove this note', () => removeItem(i)));
    }
    if (item.kind === 'quote') {
      const info = composerPartInfo(item);
      return h('span', { class: 'composer-chip composer-pill composer-chip-quote' },
        h('button', {
          class: 'composer-chip-body', type: 'button',
          'aria-label': 'Preview the quoted note', title: 'Preview the quoted note',
          onclick: () => openTextPreview(item, null),
        }, notesIcon(14, 'currentColor'),
        h('span', { class: 'composer-pill-label' }, info.label),
        h('span', { class: 'composer-pill-hint' }, info.hint)),
        pillX('Remove this quote', () => removeItem(i)));
    }
    return h('span', { class: 'composer-chip composer-pill' },
      attachmentGlyph(item.file.name),
      h('span', { class: 'composer-chip-name composer-pill-label clamp1' }, item.file.name),
      h('span', { class: 'composer-pill-hint' }, fmtBytes(item.file.size)),
      pillX('Remove ' + item.file.name, () => removeItem(i)));
  }

  function renderItems() {
    const chips = composer.items.map((item, i) => partChip(item, i));
    if (state.capture) chips.push(takeChip); // the newest part is the live one
    itemsRow.replaceChildren(...chips);
    // Every parts mutation lands here, so Send's enabled state is derived once:
    // removing the last part must disable Send, or the next tap sends an empty
    // task.
    updateSendState();
  }

  // --- the field ----------------------------------------------------------
  const field = h('textarea', {
    class: 'field composer-field', rows: '1',
    placeholder: 'Type a message…', 'aria-label': 'Your message',
  });
  const addNote = h('button', {
    class: 'linkish icon-btn composer-add', type: 'button', hidden: true,
    'aria-label': 'Keep this text as a note', title: 'Keep this text as a note',
    onclick: () => commitFieldText(),
  }, h('span', { 'aria-hidden': 'true', class: 'composer-add-glyph' }, '+'));
  function commitFieldText() {
    const value = field.value.trim();
    if (!value) return;
    composer.items.push({ kind: 'text', text: value });
    field.value = '';
    renderItems();
    syncField();
    field.focus();
  }
  /** Field state after every edit: auto-grow to at most three lines, show "+"
   *  only when there is text, and keep Send's disabled state honest. */
  function syncField() {
    field.style.height = 'auto';
    field.style.height = Math.min(field.scrollHeight || 44, 120) + 'px';
    addNote.hidden = !field.value.trim();
    updateSendState();
  }
  field.addEventListener('input', syncField);
  // A bulk paste never lands in the field as a wall of text — it becomes a
  // text PART (a pill) immediately (operator 2026-11-06, the Cursor idiom):
  // the field is for typing, the pill row is for anything bulk. Cursor's own
  // rule (2026-11-30): a single short line is just typing — default paste.
  field.addEventListener('paste', (ev) => {
    const raw = ev.clipboardData && typeof ev.clipboardData.getData === 'function'
      ? ev.clipboardData.getData('text/plain') : '';
    const value = raw.trim();
    if (!value) return; // empty or non-text paste: default behavior untouched
    if (composerPasteIsInline(value)) return; // short single line: plain text at the caret
    ev.preventDefault();
    composer.items.push({ kind: 'text', text: value, pasted: true });
    renderItems();
    syncField();
  });
  field.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (quoteMenu) closeQuoteMenu(); else closeComposer();
    }
  });
  field.addEventListener('focus', () => { if (quoteMenu) closeQuoteMenu(); });

  // --- controls -----------------------------------------------------------
  const micBtn = h('button', {
    class: 'linkish icon-btn composer-mic', type: 'button',
    'aria-label': 'Record a voice note', title: 'Record a voice note',
    onclick: () => { if (state.capture) stopCapture(false); else startTake(); },
  }, micMark(22, 'currentColor', 0));
  const sendBtn = h('button', {
    class: 'act act-primary composer-send', type: 'button',
  }, 'Send');
  const closeBtn = h('button', {
    class: 'linkish icon-btn composer-close', type: 'button',
    'aria-label': 'Close', title: 'Close',
    onclick: () => closeComposer(),
  }, crossIcon(18, 'currentColor'));

  const staging = makeAttachmentStaging(o.files || [], {
    onAdd: (files) => {
      for (const f of files) composer.items.push({ kind: 'file', file: f });
      renderItems();
      updateSendState();
    },
  });
  // The pickers' hidden inputs ride INSIDE the bar (invisible, and they die
  // with it): a file input outside the document opens no chooser in some
  // WebViews, and this bar has no staging row — the parts row is its only
  // file surface.
  const photoBtn = h('button', {
    class: 'linkish icon-btn', type: 'button',
    'aria-label': 'Attach photos or videos', title: 'Attach photos or videos',
    onclick: () => staging.openMediaPicker(),
  }, imageIcon(18, 'currentColor'));
  const fileBtn = h('button', {
    class: 'linkish icon-btn', type: 'button',
    'aria-label': 'Attach files', title: 'Attach files',
    onclick: () => staging.openFilePicker(),
  }, docIcon(18, 'currentColor'));

  // --- the quote picker (a reply into a conversation that has notes) --------
  // A compact list above the bar: pinned notes first, two lines each; a tap
  // stages that note as a quote pill, a second tap un-quotes it. Fetched with
  // the same notes endpoint the Notes panel reads.
  let quoteBtn = null;
  let quoteMenu = null;
  let quoteNotes = null;
  function closeQuoteMenu() {
    if (quoteMenu) { quoteMenu.remove(); quoteMenu = null; }
    if (quoteBtn) quoteBtn.setAttribute('aria-expanded', 'false');
  }
  function toggleQuote(note) {
    const at = composer.items.findIndex((it) => it.kind === 'quote' && it.noteId === note.id);
    if (at >= 0) composer.items.splice(at, 1);
    else composer.items.push({ kind: 'quote', noteId: note.id, text: String(note.text || '') });
    renderItems();
    paintQuoteMenu();
  }
  function paintQuoteMenu() {
    if (!quoteMenu || !quoteNotes) return;
    const quoted = new Set(composer.items.filter((it) => it.kind === 'quote').map((it) => it.noteId));
    const sorted = quoteNotes.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
    quoteMenu.replaceChildren(
      h('div', { class: 'composer-quote-head' }, 'Quote a note'),
      ...(sorted.length
        ? sorted.map((n) => h('button', {
          class: 'composer-quote-row' + (quoted.has(n.id) ? ' on' : ''), type: 'button',
          role: 'menuitemcheckbox', 'aria-checked': quoted.has(n.id) ? 'true' : 'false',
          onclick: () => toggleQuote(n),
        },
          quoted.has(n.id) ? checkIcon(14, 'currentColor') : notesIcon(14, 'currentColor'),
          h('span', { class: 'composer-quote-text' }, String(n.text || '')),
          n.pinned ? h('span', { class: 'composer-quote-pin' }, 'Pinned') : null))
        : [h('p', { class: 'composer-quote-empty' }, 'No notes in this conversation yet.')]));
  }
  async function openQuoteMenu() {
    const menu = h('div', { class: 'composer-quote-menu', role: 'menu', 'aria-label': 'Notes to quote' },
      h('p', { class: 'composer-quote-empty' }, 'Loading notes…'));
    quoteMenu = menu;
    sheetEl.append(menu);
    quoteBtn.setAttribute('aria-expanded', 'true');
    try {
      const resp = await api(notesApiPath(composer.conv.conversation_id, 'notes'));
      if (quoteMenu !== menu) return;
      quoteNotes = resp && Array.isArray(resp.notes) ? resp.notes : [];
    } catch (e) {
      if (quoteMenu !== menu) return;
      menu.replaceChildren(h('p', { class: 'composer-quote-empty', role: 'alert' }, 'Could not load notes — try again.'));
      return;
    }
    paintQuoteMenu();
  }
  if (!capture && isReply && notesFeatureOn(o.conv)) {
    quoteBtn = h('button', {
      class: 'linkish icon-btn composer-quote-btn', type: 'button',
      'aria-label': 'Quote a note', title: 'Quote a note',
      'aria-haspopup': 'menu', 'aria-expanded': 'false',
      onclick: () => { if (quoteMenu) closeQuoteMenu(); else openQuoteMenu(); },
    }, notesIcon(18, 'currentColor'));
  }

  // --- the steer cycle chip (reply into live work only) -------------------
  let steerChip = null;
  const stopLabelFor = (m) => recordingStopLabels(m).stop;
  const sendLabelFor = (m) => (composer.intent !== undefined
    ? intentButtonLabel(composer.intent, !!state.capture)
    : (state.capture ? stopLabelFor(m) : sendButtonLabel(m)));
  function paintPrimary() {
    const label = sendLabelFor(composer.steer);
    sendBtn.textContent = label;
    sendBtn.setAttribute('aria-label', label);
    sendBtn.title = label;
  }
  function updateSendState() {
    const any = composer.items.length > 0 || !!field.value.trim() || !!state.capture;
    sendBtn.disabled = !any;
  }
  if (steerable) {
    steerChip = composerSteerChip(composer, () => paintPrimary());
  }
  // Follow-ups v2: the split button's ▾ replaces the cycling chip.
  if (fuMode) steerChip = null;
  const caretBtn = fuMode
    ? h('button', {
        class: 'act act-primary fu-caret', type: 'button', 'aria-label': 'How to send', title: 'How to send',
        onclick: () => openIntentMenu(sheetEl, composer, o.conv, (intent) => { composer.intent = intent; paintPrimary(); }),
      }, '▾')
    : null;

  // The model chip (operator model select, 2026-11-13): one reply-context
  // chip beside the steer control — it shows the conversation's pinned pick
  // and opens the cascade sheet. Feedback captures carry no conversation.
  // prompt-model-steering WP3 (2026-12-06 SPEC §2.3): the chip now also
  // mounts on a NEW conversation as the creation selector (held, rides the
  // creation payload), and replies gain the per-prompt chip beside it —
  // the next send only, one-shot. They ride pillChildren (the pinned
  // pill-row literal `...pillChildren, steerChip, closeBtn` stays
  // byte-identical — phone-fixes pin), so the DOM order is
  // pill, context, model chip, prompt chip, steer chip, close.
  let modelChip = null;
  if (!capture) {
    // ONE model button per composer (operator rulings 2026-12-07): the pick
    // is TURN-SCOPED — held one-shot for the NEXT send (promptSelect on a
    // reply, creationSelect on a new conversation), never a standing
    // default. With nothing armed the chip names what the next turn will
    // use anyway: the conversation's standing default, if an older build or
    // the API wrote one.
    modelChip = composerModelChip(composer);
    pillChildren.push(modelChip);
  }

  // --- the bar ------------------------------------------------------------
  sheetEl = h('div', {
    class: 'cap-bar composer', role: 'region', 'aria-label': 'Compose',
  },
    h('div', { class: 'cap-bar-row cap-bar-pill-row' }, ...pillChildren, steerChip, closeBtn),
    targetLine,
    nudge,
    // ONE input card (Cursor idiom): the pills ride above the borderless field.
    h('div', { class: 'composer-card' },
      itemsRow,
      h('div', { class: 'cap-bar-row composer-input-row' }, field, addNote)),
    h('div', { class: 'cap-bar-row composer-actions' }, micBtn, photoBtn, fileBtn, quoteBtn, caretBtn ? h('span', { class: 'fu-sendpair' }, sendBtn, caretBtn) : sendBtn));
  sheetEl.append(...Array.from(staging.row.children));
  document.body.append(sheetEl);

  composerUi = { itemsRow, nudge, takeChip, takeTimer, field, micBtn, sendBtn, addNote,
    renderItems, paintPrimary, updateSendState, syncField, setRecordingUi, sendNow: sendComposer };
  // A take already running when this bar opened (the operator reached a
  // footer entry point mid-recording) keeps its chip and its stop glyph: the
  // bar must never hide a live microphone.
  if (state.capture) {
    takeChip.hidden = false;
    micBtn.replaceChildren(stopIcon(20, 'currentColor'));
    micBtn.setAttribute('aria-label', 'Stop recording and keep it');
    micBtn.title = 'Stop recording and keep it';
  }
  renderItems();
  paintPrimary();
  syncField();

  // --- recording ----------------------------------------------------------
  function startTake() {
    if (state.capture) return;
    // The ONE live-take object. Same fields and guarantees as before the
    // composer existed: wake lock, MIN_CAPTURE_MS, mic-failure triage, the
    // unexpected-stop salvage, the 25 min / 20 MB nudge.
    state.capture = {
      conv: composer.conv, feedback: composer.feedback, fork: composer.fork, stream: null, recorder: null,
      chunks: [], startedAt: 0, nudged: false, bytes: 0, done: false, userStop: false,
      discarded: false, wakeLock: null, tickTimer: null, wave: null,
      steer: composer.steer,
    };
    takeChip.hidden = false;
    micBtn.replaceChildren(stopIcon(20, 'currentColor'));
    micBtn.setAttribute('aria-label', 'Stop recording and keep it');
    micBtn.title = 'Stop recording and keep it';
    renderItems();
    paintPrimary();
    updateSendState();
    startCapture();
  }

  /** Reset the recording chrome after a take ends (or is dropped). */
  function setRecordingUi(off) {
    if (off) {
      takeChip.hidden = true;
      nudge.hidden = true;
      nudge.textContent = '';
      micBtn.replaceChildren(micMark(22, 'currentColor', 0));
      micBtn.setAttribute('aria-label', 'Record a voice note');
      micBtn.title = 'Record a voice note';
    }
    if (composerUi) { composerUi.renderItems(); composerUi.paintPrimary(); composerUi.updateSendState(); }
  }

  sendBtn.addEventListener('click', () => {
    if (state.capture) { composer.sendAfterStop = true; stopCapture(false); return; }
    sendComposer();
  });

  async function sendComposer() {
    if (sendBtn.disabled) return;
    sendBtn.disabled = true;
    const fieldText = field.value.trim();
    const takes = composer.items.filter((i) => i.kind === 'voice');
    const files = composer.items.filter((i) => i.kind === 'file').map((i) => i.file);
    try {
      let blob;
      let audioName;
      if (takes.length === 1) {
        blob = takes[0].blob; // one take is sent as captured, never re-encoded
      } else if (takes.length > 1) {
        // Several takes become ONE 16 kHz mono WAV with a cue point per take
        // (annotate-core's stitcher): the transcription step slices a
        // cue-carrying WAV per take, so each transcript lands under its own
        // slot line instead of being glued into one paragraph.
        let stitched = null;
        try {
          stitched = await stitchAnnotationsToWav(takes.map((t) => t.blob));
        } catch {
          showNotice('This browser could not join several recordings — send them one at a time.');
          return;
        }
        if (!stitched) {
          showNotice('That is too much audio for one message — remove a recording and try again.');
          return;
        }
        blob = stitched.blob;
        audioName = 'task.wav';
      }
      // Parts in staged order: a typed note is its words, a take is its slot
      // line (task_transcribe.py fills that line with the take's transcript).
      // The wire carries ONE text part and ONE audio part, so cross-media
      // interleaving is only as exact as these slot lines; the uncommitted
      // field text goes last.
      const text = composerPartsText(composer.items, fieldText);
      // OD-5: an operator pick on the steer chip wins; otherwise the mode is
      // re-derived at SEND from the freshest poll copy (the conversation may
      // have finished while the operator was composing).
      let steer = composer.steer;
      // Follow-ups v2: the intent travels instead of the steer (the server
      // decides once; no redirect-confirm sheet — an automatic redirect has
      // its own undo window, an explicit pick means it).
      const intent = composer.intent;
      if (intent !== undefined) steer = undefined;
      if (intent === undefined && composer.conv && !(composer.feedback || composer.fork)) {
        const live = (state.conversation && state.conversation.conversation_id === composer.conv.conversation_id)
          ? state.conversation : composer.conv;
        steer = composer.steerPicked ? composer.steer : replySteerMode(live);
        // Audit §4c-1 (2026-11-13): an explicit interrupt re-checks the running
        // age AT SEND — a pick made before the threshold was crossed still
        // confirms when the threshold is since crossed (age only grows), and a
        // chip pick that never saw a sheet confirms here. A sheet-confirmed
        // pick (composer.confirmed) is not asked twice.
        if (steer === 'interrupt' && !composer.confirmed) {
          const ageMs = runningTaskAgeMs(live, Date.now());
          if (ageMs !== null && ageMs >= STEER_REDIRECT_CONFIRM_MIN_MS) {
            sendBtn.disabled = false;
            openRedirectConfirmSheet(Math.round(ageMs / 60000),
              () => { composer.confirmed = true; sendComposer(); },
              () => { composer.steer = 'queue'; composer.steerPicked = true; sendComposer(); });
            return;
          }
        }
      }
      // WP3c (2026-12-07): an in-flight Auto-clear of the conversation's
      // standing default gates the send — the task must never be created
      // under the old default (sheet dismissed mid-PUT, Send tapped). A
      // failed clear never blocks the message: its plain notice surfaces
      // here and the send proceeds on whatever the server still holds.
      const clearNotice = await awaitModelSelectClear();
      if (clearNotice) showNotice(clearNotice);
      const body = await createTask({
        text,
        blob,
        audioName,
        files,
        continuesTaskId: composer.continuesTaskId,
        steer,
        intent,
        feedbackAbout: composer.feedback ? composer.feedback.about : undefined,
        // prompt-model-steering WP3 (SPEC §2.3): a held pick rides THIS send
        // only — the per-prompt pick on a reply, the creation pick on a new
        // conversation. Exactly one can be armed; both clear after the send.
        modelSelect: composerHeldPick(composer),
        forkOf: composer.fork ? composer.fork.about : undefined,
        forkTitle: composer.fork ? composer.fork.title : undefined,
      });
      const wasFeedback = !!composer.feedback;
      const wasFork = !!composer.fork;
      const continues = composer.continuesTaskId;
      // Sent, so nothing here is a draft any more — clear the parts before the
      // close, or closeComposer would announce a discarded draft over the
      // success notice.
      composer.items.length = 0;
      clearComposerHeldPick(composer);
      field.value = '';
      stopTakePreview();
      closeComposer(); // only after success — a failed send keeps every part
      if (wasFeedback) { showNotice('Feedback sent.'); return; }
      if (wasFork) {
        // A fork is a NEW conversation: follow it to its own thread, like any new message.
        showNotice('Fork started.');
        state.awaitRoute = { taskId: body.task_id, startedAt: Date.now() };
        pollRoute();
        return;
      }
      if (continues) {
        await refreshConversation();
        showNotice('Sent.');
        if (body && body.steer_outcome === 'pending') trackSteer(body.task_id);
      } else {
        state.awaitRoute = { taskId: body.task_id, startedAt: Date.now() };
        pollRoute();
      }
    } catch (e) {
      // The bar stays open: the parts ARE the durability. 401 already put the
      // login overlay up via api().
      if (e.status === 401) showNotice('Session expired — sign in again, then tap Send. Your message is still here.');
      else showNotice('Could not send: ' + e.message);
    } finally {
      if (composerUi) composerUi.updateSendState();
    }
  }

  // The footers' media/files buttons open the composer with the picker already
  // up — called synchronously so it stays inside the same user-gesture task
  // (a deferred picker click is blocked by every browser).
  if (o.picker === 'media') staging.openMediaPicker();
  else if (o.picker === 'files') staging.openFilePicker();
  if (o.prefill) { field.value = o.prefill; syncField(); }
  if (o.record) startTake();
  else if (o.prefill) field.setSelectionRange(field.value.length, field.value.length);
  if (!o.record) field.focus();
}

/** Close the composer and drop its draft. A live take dies with the bar (its
 *  ✕ already discards a single take; this is the whole-draft exit). */
function closeComposer() {
  if (typeof closeTextPreview === 'function') closeTextPreview();
  if (typeof stopTakePreview === 'function') stopTakePreview();
  const hadDraft = !!(state.composer && (state.composer.items.length > 0
    || (composerUi && composerUi.field.value.trim())));
  if (state.capture) stopCapture(true);
  state.composer = null;
  composerUi = null;
  closeSheet();
  if (hadDraft) showNotice('Draft discarded.');
}

// ---------------------------------------------------------------------------
// The recording hero (E19) — tap to record, tap again to stop and send.
// ---------------------------------------------------------------------------

let sheetEl = null;
let scrimEl = null;
// A composer's bottom bar preserved while the model picker overlays it. The
// bar stays in the DOM; closeSheet restores the slot instead of discarding
// the draft when the picker closes.
let preservedComposerEl = null;
let sheetTrigger = null;    // the element that opened the sheet — focus returns here on close (L6)
let sheetKeyHandler = null; // the document keydown installed while a sheet is up

// Text preview overlay (Edit C): page-level, must not use sheetEl/scrimEl globals or closeSheet()
let textPreviewEl = null;
// Staged-take preview playback (Edit D): page-level for the SAME reason —
// closeComposer is a top-level function and must be able to stop a playing
// take; while openComposer is alive this is the single shared preview player.
let takePreviewAudio = null;
function stopTakePreview() {
  if (takePreviewAudio) {
    takePreviewAudio.pause();
    if (takePreviewAudio.dataset.url) URL.revokeObjectURL(takePreviewAudio.dataset.url);
    takePreviewAudio = null;
  }
}
function closeTextPreview() {
  if (textPreviewEl) {
    textPreviewEl.remove();
    textPreviewEl = null;
  }
  document.removeEventListener('keydown', textPreviewEscHandler);
}
function textPreviewEscHandler(ev) {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    closeTextPreview();
  }
}
function openTextPreview(item, onEdit) {
  // onEdit null = view-only (a quoted note has no Edit). A pasted-code part
  // reads in a monospace, pre-wrapped block.
  // Build the preview overlay
  const backdrop = h('div', {
    class: 'scrim text-preview-scrim',
    onclick: (ev) => {
      if (ev.target === backdrop) closeTextPreview();
    },
  });
  const charCount = item.text.length;
  const isCode = item.kind !== 'quote' && !!item.pasted && composerLooksLikeCode(item.text);
  const card = h('div', {
    class: 'text-preview',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'Full text',
    tabindex: '-1',
    onclick: (ev) => ev.stopPropagation(),
  },
    h('div', { class: 'text-preview-header' },
      h('span', { class: 'pill' }, item.kind === 'quote' ? 'Note' : (isCode ? 'Code' : 'Text')),
      h('span', { class: 'sheet-secondary' }, charCount.toLocaleString() + ' characters')),
    h('div', { class: 'text-preview-body' + (isCode ? ' text-preview-code' : '') }, item.text),
    h('div', { class: 'text-preview-actions' },
      onEdit ? h('button', {
        class: 'act act-primary',
        type: 'button',
        onclick: () => {
          onEdit();
          closeTextPreview();
        },
      }, 'Edit') : null,
      h('button', {
        class: 'act act-quiet',
        type: 'button',
        onclick: closeTextPreview,
      }, 'Close')));
  backdrop.append(card);
  document.body.append(backdrop);
  textPreviewEl = backdrop;
  document.addEventListener('keydown', textPreviewEscHandler);
  card.focus();
}

/**
 * Sheet keyboard layer (L6): Escape closes (a live take is discarded first);
 * Tab cycles inside the sheet so focus can never drop to the page behind it.
 */
function onSheetKeyDown(ev) {
  if (!sheetEl) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    if (state.capture) stopCapture(true);
    else closeSheet();
    return;
  }
  if (ev.key === 'Tab') {
    const focusable = sheetEl.querySelectorAll(
      'button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])');
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  }
}

/** Installs the sheet's keydown handler once the sheet is in the DOM. */
function armSheetKeyboard() {
  if (sheetKeyHandler) document.removeEventListener('keydown', sheetKeyHandler);
  sheetKeyHandler = onSheetKeyDown;
  document.addEventListener('keydown', sheetKeyHandler);
}
// One-shot flag set when a long-press/contextmenu fires, checked-and-cleared by
// the wired element's onclick so the release click never also navigates.
let suppressClickOnce = false;

/**
 * The fixed record footer. `conv` is null for the list/triage primary
 * recorder (large button, centred, keyboard-switch pinned left) or the open
 * conversation (small button, still centred, with stop (while running) + a
 * `More actions` overflow pinned right — attach/link/share live in the
 * overflow sheet).
 *
 * Every entry point here opens the ONE composer (2026-10-24): the mic starts a
 * take in it, the keyboard opens it with the field focused, photo and file open
 * it with that picker already up.
 */
function recordFooter(conv) {
  if (!conv) {
    return h('div', { class: 'footer footer-menu' },
      h('div', { class: 'footer-left-group' },
        h('button', {
          class: 'linkish icon-btn', type: 'button',
          'aria-label': 'Type instead', title: 'Type instead',
          onclick: () => openComposer({}),
        }, keyboardIcon(18, 'currentColor'))),
      // (operator 2026-09-12: no visible caption beside the big mic — the
      // button stands alone; the accessible name stays on the button itself)
      h('div', { class: 'footer-centre' }, micButton('lg', null)),
      h('div', { class: 'footer-extras' },
        h('button', {
          class: 'linkish icon-btn', type: 'button',
          'aria-label': 'Attach photos or videos', title: 'Attach photos or videos',
          onclick: () => openComposer({ picker: 'media' }),
        }, imageIcon(18, 'currentColor')),
        h('button', {
          class: 'linkish icon-btn', type: 'button',
          'aria-label': 'Attach files', title: 'Attach files',
          onclick: () => openComposer({ picker: 'files' }),
        }, docIcon(18, 'currentColor'))));
  }
  // One compact row (operator 2026-09-10: the stacked footer covered the
  // answer text and could not be scrolled past). The state label moves into
  // the mic's accessible name; the Telegram link shortens to one word.
  // The interrupt affordance follows the TURN and the RUN (2026-10-29): a
  // terminal turn whose detached background run is still live keeps its stop
  // control — the run churns on behind a worker-reported answer, and this is
  // the only way to reach it from the UI. `orchestration_active` is the
  // server-computed live-run flag (routes.ts, over the async-work registry) —
  // never a second client-side source.
  const liveRun = !!conv.orchestration_active;
  const turnLive = !isTerminal(conv.state);
  const interrupt = turnLive || liveRun;
  const mic = micButton('sm', conv);
  // Three honest states, never a shared label: a running turn takes an
  // interrupt; a finished turn with background work still running says so; a
  // finished turn is an ordinary reply.
  const micLabel = turnLive
    ? 'Tap to interrupt with a new instruction'
    : liveRun
      ? 'Background work is still running — tap to send a new instruction'
      : 'Tap to reply into this conversation';
  mic.setAttribute('aria-label', micLabel);
  mic.setAttribute('title', micLabel);
  const kbButton = h('button', {
    class: 'linkish icon-btn', type: 'button',
    'aria-label': 'Type instead', title: 'Type instead',
    onclick: () => openComposer({ continuesTaskId: conv.latest_task_id, steer: replySteerMode(conv), conv }),
  }, keyboardIcon(18, 'currentColor'));
  // Two controls at most on the right (operator 2026-09-15: five extras
  // wrapped under the absolute mic at this width): stop while running,
  // otherwise attach stays visible instead of hiding behind `More actions`
  // (2026-09-25) — link/feedback/share still live in that overflow sheet.
  const extras = h('div', { class: 'footer-extras' },
    interrupt ? stopControl(conv) : attachButton(conv),
    moreActionsButton(conv));
  const row = h('div', { class: 'footer-row footer-compact-row footer-menu' },
    h('div', { class: 'footer-left-group' },
      kbButton),
    h('div', { class: 'footer-centre' }, mic),
    extras);
  return h('div', { class: 'footer footer-compact' }, row);
}

/**
 * The record control. `size` is 'lg' (primary, list/triage) or 'sm' (the
 * conversation reply row). `conv` is null for a fresh top-level recording, or
 * the open conversation for a reply/interrupt. A tap opens the composer and
 * starts a take in it; the same take's stop-and-send is the composer's own
 * primary button, because the bar covers this button once it is open — that is
 * what the operator actually reaches next.
 *
 * The button carries the micMark glyph itself (operator 2026-09-13: the
 * click-to-speak control must read as a mic on BOTH footer surfaces — the old
 * solid-dot core read as "record" only where it was already familiar). One
 * glyph size for both buttons since both rings are 46px; same mark and
 * currentColor pattern as the "Record again" buttons, so every voice entry
 * point now shows the one mic.
 */
function micButton(size, conv) {
  const label = conv ? 'Tap to reply' : 'Tap to record';
  const btn = h('button', {
    class: 'mic-btn mic-btn-' + size, type: 'button',
    'aria-label': label, title: label,
  }, micMark(24, 'currentColor', 0));
  wireCaptureGesture(btn, conv);
  return btn;
}

/**
 * Tap to start. A plain `<button>` click fires once per tap for mouse, touch
 * and keyboard (Enter/Space) alike, so there is exactly one code path and no
 * custom pointer/keyboard handling. Stopping happens on the composer's own
 * controls, never on this button — once the bar is open it visually and
 * functionally replaces the footer's mic until the message is sent.
 */
function wireCaptureGesture(btn, conv) {
  btn.addEventListener('click', () => {
    if (state.composer) return; // the composer is already open and owns the take
    openComposer({
      conv: conv || null,
      continuesTaskId: conv ? conv.latest_task_id : undefined,
      steer: conv ? replySteerMode(conv) : undefined,
      record: true,
    });
  });
}

/** Used by the "Record again" buttons and every mic entry point: opens the
 *  composer already recording, exactly like tapping its mic. */
function startReplyCapture(conv) {
  if (state.composer) return;
  openComposer({
    conv: conv || null,
    continuesTaskId: conv ? conv.latest_task_id : undefined,
    steer: conv ? replySteerMode(conv) : undefined,
    record: true,
  });
}

/**
 * micFailureMessage(err) triages a getUserMedia failure (vi-110868de1187): the old catch-all printed
 * "permission denied" for EVERY failure — an operator who had just granted the
 * prompt was told the opposite of the truth. Map the error name, the secure-
 * context flag and (where supported) the live permission state to the actual
 * cause and its fix. Inside the Android wrapper the failure is almost always
 * Android's own per-app Microphone permission, not the site permission; the
 * NotAllowed path there asks the native bridge whether Android's own
 * permission is on — if it is, the cause is the system-wide microphone
 * switch or a busy mic, not the permission (vi-33e18f1f63c5). Wrapper
 * builds whose bridge predates that probe get both causes named instead of
 * the old blanket permission blame (vi-d4ae9aaf4b40).
 */
async function micFailureMessage(err) {
  const name = err && err.name;
  const inWrapper = /VoiceInboxApp\//.test(navigator.userAgent);
  if (!window.isSecureContext) {
    return 'Voice capture needs a secure connection — open the app over HTTPS (or as localhost on this computer) and try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found on this device — connect or enable one and try again.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    // vi-3647b488b9b7: with a live diagnostic on record, name the actual cause
    // instead of the generic "would not start" line. No diagnostic (old cached
    // page, or a direct call) keeps the existing text unchanged.
    if (lastMicDiag) {
      if (lastMicDiag.devices.length === 0) {
        return 'Android is reporting no microphone at all to this app — check the phone-wide microphone switch (Settings, then Privacy, then Microphone) and restart the phone; a restart brings back a microphone the phone reports as missing.';
      }
      if (lastMicDiag.retry2 !== 'ok') { // retry 2 failed too — structural refusal
        return 'The microphone would not start — close other apps that may be using it, and check the system privacy settings allow microphone access. The phone is refusing this app\'s microphone even though its browser can use one — a full phone restart usually clears it. If it keeps failing after a restart, the phone maker\'s own privacy layer (common on Xiaomi, Redmi, Oppo and Vivo phones) is the likely blocker.';
      }
    }
    return 'The microphone would not start — close other apps that may be using it, and check the system privacy settings allow microphone access.';
  }
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    if (inWrapper) {
      let probed = false;
      let appPermissionOn = false;
      try {
        if (nativeBridgeHas('micPermissionGranted')) {
          const perm = nativeSyncValue(nativeBridgeCall('micPermissionGranted', []), 'vi:mic-permission', undefined);
          // 2.0.5 answers on the ticket: this message renders as unprobed now
          // (its wording already covers that case); the next diagnostic run
          // reads the cached answer.
          if (perm !== undefined) {
            appPermissionOn = !!perm;
            probed = true;
          }
        }
      } catch { /* bridge refused — treat as unprobed */ }
      if (appPermissionOn) {
        return 'The app\'s microphone permission is on, but Android is still blocking the microphone — check the phone\'s system-wide microphone switch (open Settings, then Privacy, then Microphone, and allow microphone access) and close any other app that may be using it, then try again.';
      }
      if (probed) {
        return 'Microphone permission is turned off for the Voice Inbox app — open Android Settings, then Apps, then Voice Inbox, then Permissions, and allow Microphone. Then try again.';
      }
      // Older app builds have no permission probe — name both possible causes
      // instead of re-blaming a permission the operator may already have allowed.
      return 'Android is blocking the microphone. Check both places: the Voice Inbox app\'s Microphone permission (Settings, then Apps, then Voice Inbox, then Permissions) and the phone\'s system-wide microphone switch (Settings, then Privacy, then Microphone). Then try again, closing any other app that may be using the microphone.';
    }
    let granted = false;
    try {
      const st = await navigator.permissions.query({ name: 'microphone' });
      granted = st.state === 'granted';
    } catch { /* Permissions API unsupported for microphone — generic guidance below */ }
    return granted
      ? 'The browser stopped the microphone even though permission is on — fully close and reopen the app or browser, then try again.'
      : 'Microphone permission is off for this app — open the site settings (the padlock in the address bar), set Microphone to Allow, and reload.';
  }
  return 'Could not start the microphone — try again; if it keeps failing, check the system microphone settings.';
}

// Last live diagnostic facts collected by micDiagnosticCapture (vi-3647b488b9b7);
// read by micFailureMessage to name the actual cause.
let lastMicDiag = null;

/**
 * sendMicDiagReport(facts, conv) (vi-3647b488b9b7) — fire-and-forget automatic
 * report: one plain-language line plus the diagnostic payload, posted as a
 * task into the conversation. Throttled to one report per hour and skipped
 * while signed out; every failure here is silent so it never stacks a second
 * error over the triage toast.
 */
async function sendMicDiagReport(facts, conv) {
  try {
    const lastSent = Number(localStorage.getItem('micDiagLastSent') || 0);
    if (lastSent && Date.now() - lastSent < 60 * 60 * 1000) return;
    if (typeof getToken !== 'function' || !getToken()) return; // signed out
    const labels = facts.devices.map((d) => d.label).filter(Boolean).join(', ').slice(0, 160);
    const text = 'Automatic microphone report — the app could not start the microphone and is sending details so the cause can be named.\n'
      + 'error=' + facts.error
      + ' message="' + facts.message + '"'
      + ' devices=' + facts.devices.length
      + ' labels="' + labels + '"'
      + ' permission=' + facts.permission
      + ' retry1=' + facts.retry1
      + ' retry2=' + facts.retry2
      // Shell v313: the zero-audio path's facts carry the dead take's byte
      // count and elapsed time (the figures the v310 fix was built around) —
      // render them whenever the producer supplied them.
      + (facts.bytes !== undefined ? ' bytes=' + facts.bytes : '')
      + (facts.elapsed_ms !== undefined ? ' elapsed_ms=' + facts.elapsed_ms : '')
      + ' secure=' + facts.secure
      + ' wrapper=' + facts.wrapper
      + ' shell=' + SHELL_VERSION
      + ' ua="' + String(navigator.userAgent).slice(0, 120) + '"';
    await createTask({ text, continuesTaskId: conv && conv.latest_task_id || undefined });
    localStorage.setItem('micDiagLastSent', String(Date.now()));
    showNotice('A microphone report was sent to your inbox.');
  } catch { /* silent — never stack a second error over the triage toast */ }
}

/**
 * micDiagnosticCapture(err, cap) (vi-3647b488b9b7) — the live diagnostic run
 * after a getUserMedia failure. Collects the facts the triage message needs
 * (device list, permission state, retries), then tries the two in-page
 * recoveries before giving up:
 *   retry 1 — plain getUserMedia again after a short pause;
 *   retry 2 — same, with the audio processing constraints off.
 * Returns the stream on a successful retry (startCapture continues with it
 * exactly like the original success path), or null when both retries failed
 * — in that case the facts are stored, the sheet is closed, the triage toast
 * is shown and the automatic report is fired (never awaited).
 */
async function micDiagnosticCapture(err, cap) {
  const md = navigator.mediaDevices || {};
  const facts = {
    error: err && err.name ? err.name : 'UnknownError',
    message: String((err && err.message) || '').slice(0, 200),
    secure: !!window.isSecureContext,
    wrapper: /VoiceInboxApp\//.test(navigator.userAgent),
    devices: [],          // filled by enumerateDevices
    permission: 'unknown',
    retry1: null, retry2: null,   // 'ok' | 'fail:<name>'
    version: SHELL_VERSION,
  };
  try {
    const devs = await md.enumerateDevices();
    facts.devices = devs.filter((d) => d.kind === 'audioinput')
      .map((d) => ({ label: d.label || '', isDefault: d.deviceId === 'default' }));
  } catch { /* enumeration refused — leave [] */ }
  try {
    const st = await navigator.permissions.query({ name: 'microphone' });
    facts.permission = st.state;
  } catch { /* Permissions API unsupported for microphone — 'unknown' */ }
  // Retry 1: the plain call again — transient blocks often clear in under a second.
  await new Promise((resolve) => setTimeout(resolve, 350));
  try {
    const s1 = await md.getUserMedia({ audio: true });
    facts.retry1 = 'ok';
    showNotice('The microphone was blocked for a moment but started on the second try — recording now.');
    return s1;
  } catch (e1) {
    facts.retry1 = 'fail:' + (e1 && e1.name ? e1.name : 'UnknownError');
  }
  // Retry 2: same call with the browser's audio processing off (vi-3647b488b9b7) —
  // on some phones the processing pipeline is the part that refuses to start.
  try {
    const s2 = await md.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    facts.retry2 = 'ok';
    showNotice('The microphone was blocked for a moment but started on the second try — recording now.');
    return s2;
  } catch (e2) {
    facts.retry2 = 'fail:' + (e2 && e2.name ? e2.name : 'UnknownError');
  }
  // Both retries failed — record the facts, then fall back to the triage toast
  // and fire the automatic report without awaiting it.
  lastMicDiag = facts;
  try {
    localStorage.setItem('micDiagLast', JSON.stringify({ at: Date.now(), facts }));
  } catch { /* storage blocked — the module-level facts still hold it */ }
  state.capture = null;
  closeSheet();
  showNotice(await micFailureMessage(err));
  sendMicDiagReport(facts, cap && cap.conv).catch(() => { /* never unhandled */ });
  return null;
}

async function startCapture() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
    state.capture = null;
    closeSheet();
    showNotice('Voice capture is not supported in this browser.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    clientLogFailure('mic start failed ' + String(err && err.name ? err.name : 'UnknownError').slice(0, 40));
    // vi-3647b488b9b7 (2026-09-28): instead of closing immediately, collect
    // the live diagnostic facts and run the two in-page recoveries. A retry
    // that succeeds returns its stream and recording proceeds exactly like
    // the original success path below; only when both retries fail does the
    // helper clear state.capture, close the sheet, show the triage toast and
    // send the automatic report.
    const retryStream = await micDiagnosticCapture(err, state.capture);
    if (!retryStream) return; // helper already cleared state.capture and closed the sheet
    stream = retryStream;
  }
  if (!state.capture) { // the hold ended (or was discarded) while permission was pending
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  attachRecorder(stream, state.capture); // the live cap re-checked above
}

/**
 * Wire a live take's recorder onto a stream and start it (mic-did-not-start,
 * shell v306): the success-path tail of startCapture, extracted verbatim so
 * finalizeCapture's ONE zero-audio retry can re-arm the SAME cap with a fresh
 * stream through the identical wiring. Builds fresh chunks, wires the
 * recorder stop/error listeners and the track ended listener — each tagged
 * with the take's attempt number, so a stray event from a replaced attempt
 * is a no-op in finalizeCapture — resets bytes, starts the recorder and
 * keeps the screen awake. `cap` must be the live state.capture.
 */
function attachRecorder(stream, cap) {
  const chunks = [];
  // vi-9c17b02e9171 (2026-09-13): bitrate deliberately UNPINNED. The browser
  // default (~120 kbps measured) is speech-transparent and the operator
  // rejected the 32 kbps pin as quality loss; since vi-39ab14f84f14 there is
  // no size cap on the send path, and the size-aware nudge below is a plain
  // send-it reminder instead of a bitrate cut.
  const recorder = new MediaRecorder(stream);
  recorder.addEventListener('dataavailable', (ev) => {
    if (ev.data && ev.data.size) {
      chunks.push(ev.data);
      if (state.capture) state.capture.bytes += ev.data.size;
    }
  });
  // Unexpected-stop salvage (vi-9c17b02e9171): the OS can end the mic track
  // mid-speech (screen lock, call, another app taking the mic). Finalize on
  // the recorder's own stop/error and on track end, so whatever was captured
  // is kept instead of silently dropped.
  cap.attempt = (cap.attempt || 0) + 1;
  const attempt = cap.attempt;
  recorder.addEventListener('stop', () => finalizeCapture(attempt));
  recorder.addEventListener('error', () => finalizeCapture(attempt));
  stream.getAudioTracks().forEach((t) => t.addEventListener('ended', () => {
    try { recorder.stop(); } catch { finalizeCapture(attempt); }
  }));
  const startedAt = Date.now();
  const tickTimer = setInterval(() => updateSheetTimer(Date.now() - startedAt), 100);
  Object.assign(cap, { stream, recorder, chunks, startedAt, tickTimer, bytes: 0 });
  recorder.start(1000); // 1 s timeslice: chunks accumulate mid-recording and a partial capture survives
  keepScreenAwake();
}

/**
 * The ONE automatic mic retry (mic-did-not-start, shell v306): a granted
 * stream that delivered no audio and died on its own gets exactly one fresh
 * getUserMedia on the SAME live cap. The caller set cap.micRetried and
 * cap.micRetryPending synchronously before this ran, so a retry that also
 * dies can never loop and a stray second stop/error from the dead attempt is
 * a no-op while the retry is pending (the cap stays live — done stays false,
 * the UI stays in its recording state, no "Too short" flicker). Success
 * re-arms the cap through attachRecorder and says so; rejection hands the
 * take back to finalizeCapture, which tears it down, shows the plain
 * mic-did-not-start message and sends the automatic report.
 */
async function micRetryAfterDeath(cap) {
  clearInterval(cap.tickTimer); // the dead attempt's clock stops; a fresh one rides the retry
  cap.tickTimer = null;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    // Shell v311: the operator may have stopped or discarded this take (and started another)
    // while the retry was waiting. A late refusal of an abandoned retry must touch nothing.
    if (cap.done || state.capture !== cap) return;
    cap.micRetryPending = false;
    const name = String(err && err.name ? err.name : 'UnknownError');
    clientLogFailure('mic retry failed ' + name.slice(0, 40));
    cap.micRetry1 = 'fail:' + name;
    finalizeCapture(); // finalize as a failure — no second retry
    return;
  }
  if (cap.done || state.capture !== cap) { // stopped/discarded while the retry was pending
    try { stream.getTracks().forEach((t) => t.stop()); } catch { /* already gone */ }
    return;
  }
  cap.micRetryPending = false;
  try { if (cap.stream) cap.stream.getTracks().forEach((t) => t.stop()); } catch { /* already dead */ }
  // Shell v313: the granted stream alone is not success — attachRecorder can
  // still throw on it (MediaRecorder constructor NotSupportedError, start()
  // InvalidStateError; plausible on iOS Safari). Bare, that orphans a live
  // granted stream (mic left hot, unhandled rejection from this fire-and-
  // forget call) and a later keep-stop could stage the dead attempt's
  // container bytes as a real recording. The same honest dead-take teardown
  // as a refused retry: stop the fresh tracks, mark the retry failed,
  // finalize — nothing staged, the plain message and the report fire.
  try {
    attachRecorder(stream, cap);
  } catch (err) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch { /* already gone */ }
    if (cap.done || state.capture !== cap) return; // stopped/discarded meanwhile — touch nothing
    const name = String(err && err.name ? err.name : 'UnknownError');
    clientLogFailure('mic retry attach failed ' + name.slice(0, 40));
    cap.micRetry1 = 'fail:' + name;
    finalizeCapture(); // finalize as a failure — no second retry
    return;
  }
  showNotice('The microphone stopped for a moment but started again — recording now.');
}

/**
 * Diagnostic facts for the mic-did-not-start exit (shell v306), in the same
 * shape micDiagnosticCapture builds for the getUserMedia-failure path (same
 * device/permission collection), plus the zero-audio specifics: the retry
 * verdict, the dead take's elapsed time and its zero bytes.
 */
async function micDiagFacts(message, cap, elapsed) {
  const facts = {
    error: 'MicDiedZeroAudio',
    message,
    secure: !!window.isSecureContext,
    wrapper: /VoiceInboxApp\//.test(navigator.userAgent),
    devices: [],          // filled by enumerateDevices
    permission: 'unknown',
    retry1: String(cap.micRetry1 || (cap.micRetried ? 'ok' : 'skipped')),
    retry2: null,
    elapsed_ms: elapsed,
    bytes: Number(cap.bytes) || 0, // what the recorder handed back for the dead take (a real browser gives 4–9 KB of container data)
    version: SHELL_VERSION,
  };
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    facts.devices = devs.filter((d) => d.kind === 'audioinput')
      .map((d) => ({ label: d.label || '', isDefault: d.deviceId === 'default' }));
  } catch { /* enumeration refused — leave [] */ }
  try {
    const st = await navigator.permissions.query({ name: 'microphone' });
    facts.permission = st.state;
  } catch { /* Permissions API unsupported for microphone — 'unknown' */ }
  return facts;
}

/**
 * Assemble a finished take and STAGE it in the composer (the composer wave,
 * 2026-10-24: the same funnel used to submit; now it stages, because a message
 * can hold several takes and Send assembles them once). Runs EXACTLY ONCE per
 * recording, always through the recorder's stop/error events — an operator
 * stop, or the system ending the mic mid-speech. A take under MIN_CAPTURE_MS is
 * always dropped (a mis-tap is not a recording); an interrupted take is kept
 * with an honest notice, so capture never silently vanishes.
 *
 * Mic-did-not-start (shell v306): a take with ZERO audio that ended on its own
 * (no operator stop, no discard) never says "Too short" — that blames the
 * operator's tap for a microphone that never delivered audio. It retries the
 * microphone EXACTLY ONCE on the same live cap (cap.micRetried is armed
 * synchronously before the first await, so a retry that also dies can never
 * loop; a stray second stop/error during the pending retry is a no-op). If the
 * retry also dies with zero audio — or is refused, or the composer bar is
 * already gone — the take is torn down like any finalize, with a plain message
 * naming the browser fix and the automatic diagnostic report, regardless of
 * elapsed. An operator stop or discard (cap.userStop / cap.discarded) keeps
 * the existing too-short / empty / interrupted behaviour untouched.
 * Shell v310: "no audio" is no longer decided by counting bytes. A real browser hands
 * back 4–9 KB of container data for a track switched off 20 ms in, so a take that
 * ended on its own before reaching MIN_CAPTURE_MS is a microphone that did not start
 * whatever it weighs; a dead take with bytes logs and reports "inside the first
 * second", one with none keeps "with zero audio". A keep-stop while the one retry is
 * still waiting takes the same exit (nothing usable exists, nothing is staged); a
 * discard is silent at any length.
 */
function finalizeCapture(fromAttempt) {
  const cap = state.capture;
  if (!cap || cap.done) return;
  if (fromAttempt !== undefined && fromAttempt !== cap.attempt) return; // stray event from a replaced attempt
  const zeroAudio = !(Array.isArray(cap.chunks) && cap.chunks.some((c) => c && c.size > 0));
  // Shell v310: a REAL browser does not hand back zero bytes for a dead take. Measured in
  // Chrome 158 on macOS with the built-in microphone (2026-12-07): a track switched off 20 ms
  // after it started still yields ONE blob of 4–9 KB of container data, delivered 300–650 ms
  // later, then the recorder's stop — so a byte count cannot tell "no audio" there, and the
  // take landed in "Too short" exactly when this rule should have fired. What identifies a
  // microphone that did not start is the take itself: it ended on its own — no operator stop,
  // no discard (a keep-stop inside the first second is ignored since v305, so an operator
  // cannot end a take that early) — before it reached MIN_CAPTURE_MS, whatever it weighs.
  // Zero bytes at any length stays the same verdict.
  const elapsed = cap.startedAt ? Date.now() - cap.startedAt : 0;
  const endedOnItsOwn = !cap.userStop && !cap.discarded;
  if (cap.micRetryPending && endedOnItsOwn) return; // stray second stop/error while the one retry is pending
  // The take's recorder already died once and the operator keep-stopped it while the one retry
  // was still waiting for the microphone: nothing usable exists, whatever the dead recorder
  // handed back — the same honest exit, never a staged part made of container data.
  const endedMidRetry = !!cap.micRetryPending && cap.userStop && !cap.discarded;
  // Shell v311: the retry was refused and hands the take back here. A refusal can answer long
  // after the take started — a busy device replies late — while `startedAt` still holds the
  // original start, so the first-second test would pass and the dead take's container data
  // would be staged as a recording. A refused retry is the microphone not starting, whenever
  // it answers.
  const retryRefused = String(cap.micRetry1 || '').indexOf('fail:') === 0;
  const diedHow = zeroAudio ? 'with zero audio' : (endedMidRetry ? 'before its retry could answer' : 'inside the first second');
  let micDiedReason = null;
  if (endedMidRetry) cap.micRetry1 = 'cut short';
  const micDied = retryRefused || (endedOnItsOwn && (zeroAudio || elapsed < MIN_CAPTURE_MS)) || endedMidRetry;
  if (micDied) {
    clientLogFailure('mic died ' + diedHow);
    if (!cap.micRetried && state.composer) { // ONE retry per take — nothing to re-enter without the composer bar
      cap.micRetried = true;
      cap.micRetryPending = true;
      micRetryAfterDeath(cap); // async; the cap stays live (done stays false) while it runs
      return;
    }
    micDiedReason = endedMidRetry
      ? 'operator ended the take while the retry was still waiting'
      : cap.micRetried
        ? (String(cap.micRetry1 || '').indexOf('fail:') === 0 ? 'retry rejected' : 'retry died ' + diedHow)
        : 'retry skipped — the composer was already closed';
  }
  cap.done = true;
  state.capture = null;
  clearInterval(cap.tickTimer);
  releaseWakeLock(cap);
  try { if (cap.stream) cap.stream.getTracks().forEach((t) => t.stop()); } catch { /* already stopped */ }
  const composer = state.composer;
  const sendAfter = !!(composer && composer.sendAfterStop);
  if (composer) composer.sendAfterStop = false;
  if (composerUi) composerUi.setRecordingUi(true);
  if (micDiedReason) {
    showNotice('The microphone did not start — nothing was recorded. Fully close and reopen your browser or the app (quit it completely, not just the window) so it rebuilds its audio connection, check the system microphone settings still allow it, and if a Bluetooth headset is the input, switch to the device\'s own microphone; then try again.');
    if (String(micDiedReason).indexOf('retry died') === 0) {
      clientLogFailure('mic retry died ' + diedHow);
    }
    micDiagFacts(micDiedReason, cap, elapsed)
      .then((facts) => sendMicDiagReport(facts, cap.conv).catch(() => { /* never unhandled */ }))
      .catch(() => { /* facts refused — the plain message already fired */ });
    if (sendAfter && composerUi) composerUi.sendNow();
    return;
  }
  const tooShort = elapsed < MIN_CAPTURE_MS;
  if (cap.discarded || tooShort) {
    if (tooShort && !cap.discarded) showNotice('Too short — nothing was recorded.'); // a discard is the operator's own choice — silent at any length (shell v310)
    if (sendAfter && composerUi) composerUi.sendNow();
    return;
  }
  const blob = new Blob(cap.chunks, { type: (cap.recorder && cap.recorder.mimeType) || 'audio/webm' });
  if (blob.size <= 0) {
    showNotice('Recording came back empty — mic permission or a very short tap; try again.');
    if (sendAfter && composerUi) composerUi.sendNow();
    return;
  }
  if (!cap.userStop) {
    const secs = Math.floor(elapsed / 1000);
    showNotice('Recording was interrupted after ' + Math.floor(secs / 60) + ':'
      + String(secs % 60).padStart(2, '0') + ' — it is kept in your message.');
  }
  if (!composer) return; // the bar closed mid-capture: nothing to stage it into
  composer.items.push({ kind: 'voice', blob, secs: Math.round(elapsed / 1000) });
  if (composerUi) {
    composerUi.renderItems();
    composerUi.updateSendState();
  }
  if (sendAfter && composerUi) composerUi.sendNow();
}

/**
 * Operator stop: mark intent, then stop the recorder — its stop event runs
 * finalizeCapture. `discard` drops the partial take instead of keeping it.
 * The composer bar stays open in both cases (it is the message being built).
 * Shell v310: a take whose recorder already died is finalized here directly. Chrome's
 * recorder.stop() on a stopped recorder neither throws nor fires any event (measured
 * 2026-12-07), so the old catch never ran and a stop or discard during the pending mic
 * retry was lost — the retry then revived a take the operator had cancelled.
 */
function stopCapture(discard) {
  const cap = state.capture;
  if (!cap || cap.done) return;
  if (discard !== true && (!cap.recorder || Date.now() - (cap.startedAt || 0) < MIN_CAPTURE_MS)) return;
  cap.discarded = !!discard;
  if (!cap.recorder) { // permission still pending — nothing captured yet
    cap.done = true;
    state.capture = null;
    clearInterval(cap.tickTimer);
    releaseWakeLock(cap);
    if (cap.stream) cap.stream.getTracks().forEach((t) => t.stop());
    if (composerUi) composerUi.setRecordingUi(true);
    return;
  }
  cap.userStop = true;
  try {
    // Shell v310: on a take whose recorder already died, Chrome's stop() neither throws nor
    // fires any event (measured 2026-12-07) — the old catch never ran, so a stop or discard
    // during the pending mic retry was lost and the retry then revived a cancelled take.
    if (cap.recorder.state === 'inactive') throw new Error('recorder already stopped');
    cap.recorder.stop(); // its stop event runs finalizeCapture (asynchronously in a real browser)
  } catch { finalizeCapture(); }
}

/**
 * A screen wake lock while recording (vi-9c17b02e9171): the most common
 * mid-speech cutoff on a phone is the screen auto-locking while the operator
 * talks without touching the screen — the OS then suspends the page and ends
 * the mic. Keeping the screen awake keeps the recording alive. Unsupported
 * or denied lock is a silent no-op: recording still works without it.
 */
async function keepScreenAwake() {
  const cap = state.capture;
  if (!cap || !('wakeLock' in navigator)) return;
  // A sentinel the browser auto-released on hide stays truthy — treat it as
  // absent so the re-acquire path (applyVisibility) actually re-arms. Assign
  // first, then check done, so a finalize that ran during the await cannot
  // strand an unreleased sentinel on a dead cap (verifier findings 1+2).
  if (cap.wakeLock && !cap.wakeLock.released) return;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    cap.wakeLock = sentinel;
    if (cap.done) releaseWakeLock(cap);
  } catch { /* unsupported/denied */ }
}

function releaseWakeLock(cap) {
  if (cap && cap.wakeLock) {
    try { cap.wakeLock.release(); } catch { /* already released */ }
    cap.wakeLock = null;
  }
}

/**
 * The quoted target label every composer header that names a conversation
 * shares (a reply's "into" and the feedback capture's "about"): the canonical
 * conversationLines title — set title, else the first sentence of the answer,
 * else the request text — capped at 40 characters, so the bar names its target
 * exactly the way the list and the feedback sheet name it.
 */
function sheetTargetQuote(conv) {
  return '“' + String(conversationLines(conv).title).slice(0, 40) + '”';
}

function closeSheet() {
  const restoreComposer = preservedComposerEl !== null;
  if (!restoreComposer && state.composer) { state.composer = null; composerUi = null; }
  if (scrimEl) scrimEl.remove();
  if (sheetEl) sheetEl.remove();
  scrimEl = null;
  sheetEl = null;
  if (restoreComposer) {
    sheetEl = preservedComposerEl;
    preservedComposerEl = null;
  }
  if (sheetKeyHandler) {
    document.removeEventListener('keydown', sheetKeyHandler);
    sheetKeyHandler = null;
  }
  if (sheetTrigger) {
    const back = sheetTrigger;
    sheetTrigger = null;
    if (back.isConnected && typeof back.focus === 'function') back.focus();
  }
}

function updateSheetTimer(ms) {
  const el = document.getElementById('sheet-timer');
  if (!el) return;
  const totalSecs = Math.floor(ms / 1000);
  const mm = Math.floor(totalSecs / 60);
  const ss = totalSecs % 60;
  el.textContent = mm + ':' + String(ss).padStart(2, '0');
  // Time-or-size nudge (vi-ed1d56beebe1, re-tuned vi-9c17b02e9171): swap the
  // primary label once per recording — at 25 min, or at 20 MB captured when
  // the device's default bitrate accumulates faster than the clock. Nothing
  // is capped and nothing stops automatically (caps are opt-in server-side,
  // vi-39ab14f84f14); this is a plain send-it reminder.
  if (state.capture && !state.capture.nudged
    && (ms >= RECORDING_NUDGE_MS || state.capture.bytes >= RECORDING_NUDGE_BYTES)) {
    state.capture.nudged = true;
    const nudge = document.getElementById('sheet-nudge');
    if (nudge) {
      nudge.textContent = state.capture.bytes >= RECORDING_NUDGE_BYTES
        ? 'Twenty MB captured — send whenever you\'re ready'
        : 'Twenty-five minutes — send whenever you\'re ready';
      nudge.hidden = false;
    }
  }
}

// ---------------------------------------------------------------------------
// Feedback capture (E20) — the flag buttons, their long-press, and the sheet.
// Typing and recording both live in the one composer now (2026-10-24).
// ---------------------------------------------------------------------------

/**
 * Long-press-to-give-feedback gesture wiring (spec 2026-09-13 §5.1.2): a 500 ms
 * pointerdown timer, cancelled by pointerup/pointercancel/pointermove beyond a
 * 10 px slop (so scrolling never fires it); contextmenu (the mobile
 * long-press/right-click path) preventDefaults and fires it directly. When the
 * gesture fires, `suppressClickOnce` makes the element's own onclick swallow
 * the release click so the press never also navigates.
 */
function wireFeedbackGestures(el, onOpen) {
  let startX = 0, startY = 0, timer = null;
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  el.addEventListener('pointerdown', (e) => {
    suppressClickOnce = false;                     // a fresh press re-arms the click
    if (e.pointerType === 'mouse' && e.button !== 0) return; // right-click: contextmenu owns it
    startX = e.clientX; startY = e.clientY;
    cancel();
    timer = setTimeout(() => { timer = null; suppressClickOnce = true; onOpen(); }, 500);
  });
  el.addEventListener('pointermove', (e) => {
    if (timer && Math.hypot(e.clientX - startX, e.clientY - startY) > 10) cancel(); // scroll never fires it
  });
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    suppressClickOnce = true;                      // mobile long-press path
    onOpen();
  });
}

/**
 * Message-level feedback (2026-09-16): the visible per-turn flag, opening the
 * same sheet the list row's ⋯/long-press opens but with `about` = the task id
 * — POST /tasks + the route pipeline already resolve a task ref to task-level
 * framing briefed from the owning conversation. `variant === 'chip'` gives the
 * 44px icon-btn idiom for the answer's act-row beside Copy; the bare form is
 * the quiet 36px flag on .turn-said and collapsed .recap-item headers.
 * pointerdown is stopPropagation'd so a press on the flag can't also arm the
 * row's long-press timer; contextmenu is left to bubble — right-clicking the
 * flag opens the same sheet through the row's own handler. The sheet's title
 * names the message's own first words so the target is directly identified.
 */
function messageFeedbackButton(task, conv, variant) {
  return h('button', {
    class: variant === 'chip' ? 'linkish icon-btn' : 'turn-fb',
    type: 'button',
    'aria-label': 'Give feedback on this message',
    title: 'Give feedback on this message',
    onpointerdown: (e) => e.stopPropagation(),
    onclick: () => openFeedbackSheet({ about: task.task_id, title: turnRequestLabel(task) }),
  }, flagIcon(16, 'currentColor'));
}

/**
 * Conversation-level feedback reachable INSIDE the thread (2026-10-03): the
 * same quiet 36px flag idiom as the per-turn button, but the sheet targets the
 * WHOLE conversation — identical semantics to the list row-actions sheet's
 * 'Give feedback' entry (openFeedbackSheet about: conversation_id; a tap opens
 * a NEW conversation carrying feedback_about).
 */
function conversationFeedbackButton(conv) {
  return h('button', {
    class: 'turn-fb',
    type: 'button',
    'aria-label': 'Give feedback on this conversation',
    title: 'Give feedback on this conversation',
    onclick: () => openFeedbackSheet({ about: conv.conversation_id, title: conversationLines(conv).title }),
  }, flagIcon(16, 'currentColor'));
}

/**
 * The feedback capture sheet (spec 2026-09-13 §5.1.4): typed feedback about a
 * conversation or task, or "Record instead" to switch to the existing record
 * control flow. Sending creates a NEW conversation carrying `feedback_about` —
 * never a reply into the target — and the operator stays put (no awaitRoute,
 * no pollRoute).
 */
function openFeedbackSheet({ about, title }) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  const textarea = h('textarea', { class: 'field', 'aria-label': 'What is the feedback about?' });
  const staging = makeAttachmentStaging();
  const send = h('button', {
    class: 'act act-primary icon-btn', type: 'button',
    'aria-label': 'Send feedback', title: 'Send feedback',
  }, planeIcon(18, 'currentColor'));
  const cancel = h('button', {
    class: 'act act-quiet icon-btn', type: 'button',
    'aria-label': 'Cancel', title: 'Cancel',
  }, crossIcon(18, 'currentColor'));
  const record = h('button', {
    class: 'act act-quiet icon-btn', type: 'button',
    'aria-label': 'Record instead', title: 'Record instead',
    onclick: () => { const carried = staging.files(); closeSheet(); openComposer({ feedback: { about, title }, files: carried, record: true }); },
  }, micMark(18, 'currentColor', 0));
  scrimEl = h('div', { class: 'scrim' });
  const pillChildren = [h('span', { class: 'pill' }, 'Give feedback on this')];
  if (title) {
    pillChildren.push(h('span', { class: 'sheet-secondary' }, 'about “' + String(title).slice(0, 40) + '”'));
  }
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Send feedback',
  },
    h('div', { class: 'pill-row' }, ...pillChildren),
    textarea,
    staging.row,
    h('div', { class: 'act-row' }, staging.mediaButton, staging.fileButton, send, cancel, record));
  cancel.addEventListener('click', closeSheet);
  scrimEl.addEventListener('click', closeSheet);
  send.addEventListener('click', async () => {
    const value = textarea.value;
    const staged = staging.files();
    if (!value.trim() && staged.length === 0) return;
    closeSheet();
    try {
      await createTask({ text: value.trim() ? value : undefined, files: staged, feedbackAbout: about });
      showNotice('Feedback sent.');
    } catch (e) {
      // This sheet already closed, so the staged files are gone — never tell the
      // operator the attachment was kept.
      if (e.status === 0 && staged.length > 0) showNotice('The upload did not go through. Reopen feedback and attach it again.');
      else if (e.status !== 401) showNotice('Could not send: ' + e.message);
    }
  });
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  textarea.focus();
}

/**
 * The fork sheet (2026-12-07): the operator names the new conversation, then
 * the composer opens in Fork mode — the first message (typed or recorded)
 * opens the new conversation with the original's history and notes. The
 * original is never changed.
 */
function openForkSheet({ about, title }) {
  if (sheetEl) closeSheet();
  sheetTrigger = document.activeElement;
  const input = h('input', {
    class: 'field', type: 'text', maxlength: '60', value: String(title || '').slice(0, 60),
    'aria-label': 'Title for the new conversation',
  });
  const cancel = h('button', {
    class: 'act act-quiet icon-btn', type: 'button', 'aria-label': 'Cancel', title: 'Cancel',
  }, crossIcon(18, 'currentColor'));
  const go = h('button', { class: 'act act-primary', type: 'button' }, 'Continue');
  scrimEl = h('div', { class: 'scrim' });
  scrimEl.addEventListener('click', closeSheet);
  sheetEl = h('div', {
    class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Fork conversation',
  },
    h('div', { class: 'pill-row' }, h('span', { class: 'pill' }, 'Fork conversation')),
    h('p', { class: 'sheet-secondary' }, 'Starts a new conversation with the same history and notes. The original stays as it is.'),
    input,
    h('div', { class: 'act-row' }, go, cancel));
  cancel.addEventListener('click', closeSheet);
  const start = () => {
    const value = input.value.trim();
    if (!value) { showNotice('Give the new conversation a title.'); input.focus(); return; }
    closeSheet();
    openComposer({ fork: { about, title: value } });
  };
  go.addEventListener('click', start);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); start(); } });
  document.body.append(scrimEl, sheetEl);
  armSheetKeyboard();
  input.focus();
  input.select();
}

// ---------------------------------------------------------------------------
// Polling and visibility (E21)
// ---------------------------------------------------------------------------

let pollTimer = null;
let wsSocket = null;
/** Stamp of the last frame of ANY kind (nudge or pong) — the dead check. */
let lastWsFrameAt = 0;
/** Stamp of the last NUDGE frame — the silence watchdog (pongs don't count:
 *  a pong proves the edge lives, not the home chain behind it). */
let lastNudgeAt = 0;
let wsReconnectAttempt = 0;
let wsKeepaliveTimer = null;
let wsReconnectTimer = null;

/**
 * Live-update WebSocket (2026-11-04 ws-push wave; SSE retired): `changed`
 * means inbox data moved (the client refetches its own tenant view — nudge
 * only, no payload); `reload` means the PWA shell itself changed on disk.
 * The SAME `/api/v1/ws` path serves direct and relay origins (D1 parity —
 * zero origin special-casing). While connected there is NO poll interval;
 * POLL_MS is the degraded-mode backstop (30 s) for a dead or reconnecting
 * socket, exactly like the old SSE fallback role.
 */
function connectStream() {
  disconnectStream();
  const token = getToken();
  if (!token || document.hidden || !('WebSocket' in window)) return;
  try {
    const socket = new WebSocket(
      (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host +
      API + '/ws?token=' + encodeURIComponent(token) + '&shell=' + SHELL_VERSION);
    wsSocket = socket;
    lastWsFrameAt = Date.now();
    lastNudgeAt = Date.now();
    socket.onopen = () => {
      if (socket !== wsSocket) return;
      lastWsFrameAt = Date.now();
      lastNudgeAt = Date.now();
      wsReconnectAttempt = 0;
      stopPolling(); // connected mode carries NO interval
      // Catch up on whatever changed while the socket was down or opening
      // (audit-fix wave AF-02): nothing else refetches on connect, and the
      // relay sends no frame when a socket opens.
      pollTick().catch(() => {});
    };
    socket.onmessage = (ev) => {
      if (socket !== wsSocket) return;
      lastWsFrameAt = Date.now();
      stopPolling(); // any frame ends the degraded poll
      if (ev.data === 'pong') return;
      let frame = null;
      try { frame = JSON.parse(ev.data); } catch { /* not JSON — ignore */ }
      if (frame && frame.event === 'changed') {
        lastNudgeAt = Date.now();
        pollTick().catch(() => {});
      } else if (frame && frame.event === 'reload') {
        lastNudgeAt = Date.now();
        updateAndReload();
      }
    };
    const onDead = () => {
      if (socket !== wsSocket) return;
      disconnectStream();
      startPolling();          // degraded 30 s poll while the socket is down
      wsScheduleReconnect();   // 1/2/5/10/30 s backoff ladder, capped at 30 s
    };
    socket.onclose = onDead;
    socket.onerror = onDead;
    wsKeepaliveTimer = setInterval(() => {
      if (socket !== wsSocket) return;
      try { if (socket.readyState === 1) socket.send('ping'); }
      catch { onDead(); return; }
      if (Date.now() - lastWsFrameAt > WS_DEAD_MS) { onDead(); return; }
      // Silence watchdog: connected AND visible but no NUDGE for 10 min → one
      // probe. lastNudgeAt updates on the probe, so it re-arms by the passage
      // of time (at most one probe per 10 min while silence persists).
      if (!document.hidden && Date.now() - lastNudgeAt > WS_STALE_SILENCE_MS) {
        lastNudgeAt = Date.now();
        pollTick().catch(() => {});
      }
    }, WS_KEEPALIVE_MS);
  } catch {
    wsSocket = null;
    startPolling();          // constructor threw — degrade, still retry
    wsScheduleReconnect();
  }
}

function disconnectStream() {
  if (wsKeepaliveTimer) clearInterval(wsKeepaliveTimer);
  wsKeepaliveTimer = null;
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  if (wsSocket) {
    wsSocket.close();
    wsSocket = null;
  }
}

/**
 * A new shell is on disk — triggered by a push-channel `reload` frame, by an
 * `x-shell-version` header mismatch in `api()`, or by a controllerchange.
 *
 * Who reloads (shell v314, 2026-12-08): a plain browser reloads itself as soon
 * as the new shell is live and nothing is in flight — no recording, no open
 * composer, no sheet, form set or input widget on screen, no typed text in
 * any field (`shellUpdateInFlight`). A
 * detection that arrives while work IS in flight defers, and burns no attempt.
 * The Android wrapper (`SHELL_WRAPPER`) keeps the ask-first bar. The automatic
 * reload is the operator's choice of 2026-12-07; the never-auto-reload rule of
 * 2026-10-27 still holds for the wrapper, where an automatic reload once
 * looped: a WebView serving the old app.js into the new versioned cache made
 * window.location.reload() fire again and again with no way out.
 *
 * A first-ever activation is not an update (shell v314, v315): the worker's
 * first claim fires controllerchange too. `updateAndReload` refuses it when the
 * page had no controller at boot, and that refusal arms the next one.
 *
 * The belt under both paths (WP-13): a persisted per-target attempt ceiling
 * (vi.shell_update_attempts, sessionStorage) stops prompting AND reloading
 * after 3 attempts at the same target, logging once; a different target re-arms it.
 */
const LS_UPDATE_PROMPTED = 'vi.shell_update_prompted';
const LS_UPDATE_ATTEMPTS = 'vi.shell_update_attempts';
/**
 * Attempt ceiling per target version (WP-13, 2026-10-28): 3. A client that
 * still cannot reach the target after three tries is not going to get there on
 * its own (the 2026-10-27 loop fired every ~4 s per poll tick, so attempts
 * exhaust in seconds once a shell cannot land). Two prompts reach the
 * operator, the third detection goes quiet and is logged once — the next
 * investigation starts from evidence, not a network log. A DIFFERENT target
 * version re-arms the counter, so a genuine new release is never suppressed by
 * a previous version's spent attempts.
 */
const SHELL_UPDATE_MAX_ATTEMPTS = 3;
let shellUpdatePrompted = false;

/** True when this version's prompt was already shown and dismissed this session. */
function updatePromptAlreadyShown(version) {
  try {
    return sessionStorage.getItem(LS_UPDATE_PROMPTED) === String(version);
  } catch {
    return false;
  }
}

function markUpdatePromptShown(version) {
  try { sessionStorage.setItem(LS_UPDATE_PROMPTED, String(version)); } catch { /* private mode */ }
}

/**
 * The persisted { version, attempts, logged } record. Every sessionStorage
 * touch is try/caught: private mode degrades to null, and the callers fall
 * back to today's in-memory behaviour — never throw, never block the app.
 */
function readShellUpdateAttempts() {
  try {
    const raw = sessionStorage.getItem(LS_UPDATE_ATTEMPTS);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const attempts = Number(parsed.attempts);
    if (typeof parsed.version !== 'string' || !Number.isFinite(attempts) || attempts < 0) return null;
    return { version: parsed.version, attempts, logged: parsed.logged === true };
  } catch {
    return null;
  }
}

function writeShellUpdateAttempts(record) {
  try { sessionStorage.setItem(LS_UPDATE_ATTEMPTS, JSON.stringify(record)); } catch { /* private mode */ }
}

/**
 * The pure decision (unit-tested headlessly): given the shell this page runs,
 * the version it is trying to reach and the persisted record, produce the next
 * action AND the record to write. 'noop' when there is nothing to reach;
 * 'prompt' while attempts remain; 'suppress' once attempts are spent. The
 * record returned for 'prompt' carries the incremented attempt; the record for
 * 'suppress' carries `logged` — flip it after logging once.
 */
function shellUpdateDecision(currentVersion, target, recorded) {
  if (!target || target === currentVersion) {
    return { action: 'noop', record: recorded ?? null };
  }
  const sameTarget = recorded && recorded.version === target;
  const attempts = sameTarget ? recorded.attempts : 0;
  const logged = sameTarget ? recorded.logged === true : false;
  if (attempts + 1 >= SHELL_UPDATE_MAX_ATTEMPTS) {
    return { action: 'suppress', record: { version: target, attempts: attempts + 1, logged } };
  }
  return { action: 'prompt', record: { version: target, attempts: attempts + 1, logged } };
}

/** Persisted-attempt gate shared by every update/reload entry. Logs once on
 *  the transition to 'suppress' and stamps the record so the log fires only
 *  once per version per session. */
function shellUpdateAttempt(target) {
  const decision = shellUpdateDecision(SHELL_VERSION, target, readShellUpdateAttempts());
  writeShellUpdateAttempts(decision.record);
  if (decision.action === 'suppress' && !decision.record.logged) {
    clientLogFailure('shell update attempts exhausted at ' + String(target));
    writeShellUpdateAttempts({ ...decision.record, logged: true });
  }
  return decision.action;
}

/**
 * The one shell-update prompt: a persistent, dismissible bar with a single
 * explicit action. No timeout — an auto-dismissing prompt the operator misses is
 * worse than none, and the whole point is that THEY choose when to reload.
 */
function showUpdatePrompt(version) {
  if (shellUpdatePrompted) return;
  if (updatePromptAlreadyShown(version)) return;
  shellUpdatePrompted = true;
  markUpdatePromptShown(version);
  document.getElementById('shell-update-prompt')?.remove();

  const bar = h('div', { class: 'shell-update-prompt', id: 'shell-update-prompt', role: 'status' });
  const text = h('span', { class: 'shell-update-text' }, 'A new version of the app is ready.');
  const refresh = h('button', {
    class: 'shell-update-btn', type: 'button',
    onclick: () => { shellReloadDone = true; window.location.reload(); },
  }, 'Refresh');
  const dismiss = h('button', {
    class: 'shell-update-dismiss', type: 'button', 'aria-label': 'Dismiss',
    onclick: () => bar.remove(),
  }, '✕');
  bar.append(text, refresh, dismiss);
  document.body.appendChild(bar);
}

/** WK-6: whether this page has ever had a service worker controlling it. Set by
 *  boot() BEFORE sw.js is registered; a first-ever activation claims the page
 *  and fires controllerchange, which is NOT an update. */
let shellControllerHadControl = null;
function setShellControllerHadControl(v) { shellControllerHadControl = v === true; }

/** The Android wrapper never auto-reloads — an automatic reload looped there
 *  (2026-10-27); it keeps the ask-first bar. Read once at module load. */
const SHELL_WRAPPER = /VoiceInboxApp\//.test(navigator.userAgent);

/** True while reloading would destroy work the operator is doing (WK-7). */
function shellUpdateInFlight() {
  if (state.capture) return true;
  if (state.composer) return true;
  try {
    // Only a widget that can hold an answer counts (v316). The out-of-date
    // card's own "Refresh the app" button and the "Could not load" notices are
    // `.widget` blocks too: counted, they held every update back for as long
    // as they were on screen.
    if (document.querySelector('.sheet, .formset, .widget[data-widget-kind]')) return true;
    // Typed text anywhere else on screen is a draft too (v316): a note in the
    // dock, a search, a to-do being added, a pairing code.
    const fields = document.querySelectorAll('textarea, input[type="text"], input[type="search"], input[type="email"], input[type="url"], input[type="tel"], input[type="password"], input:not([type])');
    return Array.from(fields).some((el) => typeof el.value === 'string' && el.value.trim() !== '' && !el.disabled && !el.readOnly);
  } catch {
    return true;   // never reload when the check itself cannot run
  }
}

/** Automatic reloads are for a plain browser only; the Android wrapper keeps
 *  the ask-first bar (an automatic reload looped there, 2026-10-27). */
function shellAutoReloadEligible(wrapper) {
  return !wrapper && !shellUpdateInFlight();
}

/** The bare reload, after every gate has passed. */
function doShellReload() {
  if (shellReloadDone) return;
  shellReloadDone = true;
  window.location.reload();
}

/** One deferral timer, however many detections arrive while work is in flight. */
let shellUpdateDeferTimer = null;
function shellArmUpdateDeferral(version, fromControllerChange) {
  if (shellUpdateDeferTimer) return;
  shellUpdateDeferTimer = setTimeout(() => {
    shellUpdateDeferTimer = null;
    updateAndReload(version, fromControllerChange);
  }, 5000);
}

/**
 * The reload seam kept for callers that must reload immediately (the prompt's own
 * button). Retains the mid-recording deferral — a reload would destroy a capture.
 */
let shellReloadDone = false;
function reloadForNewShell() {
  if (shellReloadDone) return;
  if (state.capture) {
    setTimeout(reloadForNewShell, 5000);
    return;
  }
  // The persisted ceiling applies to reloads too — an operator-tapped reload is
  // operator choice (the prompt's own button calls location.reload() directly),
  // but an automatic seam that outlives its attempts goes quiet like the prompt.
  if (shellUpdateAttempt(readShellUpdateAttempts()?.version) === 'suppress') return;
  doShellReload();
}

/** The entry every detection site calls. A first-ever activation is refused; a
 *  detection while work is in flight defers without burning an attempt; a plain
 *  browser reloads itself, while the Android wrapper still asks. */
function updateAndReload(version, fromControllerChange) {
  if (shellReloadDone) return;
  // Refuse the FIRST activation only: it claims the page, so the next
  // controllerchange in this same page is a genuine update — arm it here.
  if (fromControllerChange === true && shellControllerHadControl !== true) { shellControllerHadControl = true; return; }
  if (shellUpdateInFlight()) { shellArmUpdateDeferral(version, fromControllerChange); return; }
  const target = version === undefined ? 'unknown' : version;
  if (shellUpdateAttempt(target) === 'suppress') return;
  if (shellAutoReloadEligible(SHELL_WRAPPER)) { doShellReload(); return; }
  showUpdatePrompt(target);
}

function startPolling() {
  stopPolling();
  if (document.hidden) return; // resume happens on visible
  if (wsSocket && wsSocket.readyState === 1) return; // connected: NO interval
  pollTimer = setInterval(pollTick, POLL_MS);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

/** Reconnect ladder after a dead socket: 1 s → 2 s → 5 s → 10 s → 30 s cap.
 *  The timer re-enters connectStream, whose own guards (no token, hidden)
 *  still apply — a reconnect attempt while hidden just defers to the next
 *  visibility-resume connect. */
function wsScheduleReconnect() {
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  const ladder = [1000, 2000, 5000, 10000, 30000];
  const delay = ladder[Math.min(wsReconnectAttempt, ladder.length - 1)];
  wsReconnectAttempt += 1;
  wsReconnectTimer = setTimeout(connectStream, delay);
}

// A slow response must not let ticks pile up on the single-file relay: one
// tick in flight at a time, the rest are skipped (and counted). api() has no
// timeout, so a hung fetch must not block polling forever: after 20 s a new
// tick takes over, and a tick's finally frees the guard only if it is still
// the newest one (its token is current). A skipped tick marks the view dirty
// (audit-fix wave AF-02): the newest tick runs ONE trailing tick when it
// settles, so a change frame that arrived mid-refresh is never dropped. A
// tick resets the mark when it starts, because its own fetches cover any
// change that came before them.
let pollBusyAt = 0;   // 0 = free, else the start time of the tick in flight
let pollToken = 0;
let pollDirty = false; // a tick was skipped while another ran: run one more after it
async function pollTick() {
  if (pollBusyAt && Date.now() - pollBusyAt < 20000) { perfAcc.pollSkipped++; pollDirty = true; return; }
  const myToken = ++pollToken;
  pollBusyAt = Date.now();
  pollDirty = false;
  try {
    perfAcc.pollTicks++;
    if (state.awaitRoute) await pollRoute();
    if (state.view === 'conversation') {
      await refreshConversation();
      if (isSplitViewport()) await refreshConversations(); // the split keeps the visible list pane live
    } else if (state.view === 'list' || state.view === 'triage') await refreshConversations();
    if (typeof fetchTodos === 'function') await fetchTodos();
    if (typeof refreshNotesSheet === 'function') await refreshNotesSheet();
  } finally {
    if (pollToken === myToken) {
      pollBusyAt = 0;
      if (pollDirty && !document.hidden) { pollDirty = false; pollTick().catch(() => {}); }
    }
  }
}

function applyVisibility(hidden) {
  if (hidden) {
    // vi-9c17b02e9171: a recording NO LONGER stops (nor is discarded) when
    // the page hides — it runs until the operator stops it; if the OS kills
    // the mic anyway, finalizeCapture keeps the partial in the composer.
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();  // read-aloud stops
    stopPolling();                                                     // polls pause while hidden
    pauseLiveWatch();                                                  // …and so does the live pane
    disconnectStream();                                                // …and so does the push channel
    if (state.view === 'system') stopSystemPolling();                  // …and so does the dashboard poll
    clientPerfSnapshot('hide');                                        // the last window of timings joins the ring
    if (!clientPerfMaybeUpload(true)) clientLogFlush();                // pending diagnostics leave now, not at next boot (one upload, never two)
  } else if (getToken()) {
    pollBusyAt = 0;                                                    // a fetch frozen while hidden must not hold the guard
    startPolling();                                                    // resume + immediate refresh
    resumeLiveWatch();
    connectStream();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistration().then((reg) => reg && reg.update()).catch(() => {});
    }
    if (state.capture) keepScreenAwake();                              // the OS drops the lock on hide
    if (state.view === 'conversation') refreshConversation().catch(() => {});
    else if (state.view === 'list' || state.view === 'triage') refreshConversations().catch(() => {});
    else if (state.view === 'system') startSystemPolling();            // resume + immediate refresh
  }
}

// ---------------------------------------------------------------------------
// Login (E22)
// ---------------------------------------------------------------------------

/** Cloud-gateway WP-08 (SPEC contract 8): what kind of origin is this? Asks
 * GET /auth/options once at boot, raced against an 8 s timeout (the Work
 * relay short-polls every 5 s, so a shorter timeout would read every relay
 * boot as unknown). On 200 + ok stores the answer; any other outcome leaves
 * the defaults — `via` stays null (unknown) and web push does not subscribe
 * this boot. Never throws. */
async function fetchAuthOptions() {
  try {
    const res = await Promise.race([
      fetch(API + '/auth/options'),
      new Promise((_resolve, reject) => { setTimeout(reject, AUTH_OPTIONS_TIMEOUT_MS); }),
    ]);
    if (!res || !res.ok) return;
    const body = typeof res.json === 'function' ? await res.json() : res;
    if (!body || !body.ok) return;
    state.authOptions = {
      gatewayUrl: typeof body.gateway_url === 'string' && body.gateway_url ? body.gateway_url : null,
      instanceId: typeof body.instance_id === 'string' && body.instance_id ? body.instance_id : null,
      via: body.via === 'relay' || body.via === 'direct' ? body.via : null,
      directSso: body.direct_sso === true ? true : body.direct_sso === false ? false : null,
    };
  } catch {
    // Timed out, unreachable, or a malformed body: keep the defaults (unknown).
  }
}

/** Cloud-gateway WP-08 (SPEC contract 8): redeem the one-tap pass link. Reads
 * (and clears, via history.replaceState BEFORE any network I/O) the
 * `#pass=…` fragment, posts it to /auth/pass with a RAW fetch — the
 * pair-exchange precedent, so a refusal never routes through api()'s 401
 * handler. 'ok' on a session, 'failed' on any refusal (a refusal NEVER
 * clears an existing token — the caller decides), 'none' with no fragment. */
async function redeemPassFragment() {
  const m = PASS_FRAGMENT_RE.exec(location.hash || '');
  if (!m) return 'none';
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const res = await fetch(API + '/auth/pass', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pass: m[1] }),
    });
    const body = typeof res.json === 'function' ? await res.json().catch(() => null) : res;
    if (res.ok && body && body.ok && body.session_token) {
      saveSession(body.session_token, body.tenant_id);
      return 'ok';
    }
    return 'failed';
  } catch {
    return 'failed';
  }
}

/* vi-native-adapter:BEGIN */
/** U-AND-ADAPTER (SPEC §11.5 row 1, binding design PLAN §6, PP1 lane build
 * 2026-11-26). This block owns the Android bridge boundary:
 *
 *  - `nativeBridgeCall(name, args)` is the ONLY place in this file that
 *    touches the bridge object (source pin, enforced by
 *    src/tests/native-adapter.test.ts NA1).
 *  - APK 2.0.5 ticket path: no secret crosses the boundary synchronously.
 *    The call carries a document-minted trailing `nonce` and the sync return
 *    is only the ticket `{ticket, nonce}`; the real value arrives as the
 *    resolution of this document's own pending request — native answers via
 *    evaluateJavascript on the MAIN frame (`__viNativeReply`), reply-on-demand
 *    with no load-event ordering (PLAN §6.2: resolver registered BEFORE the
 *    call, registry keyed by nonce).
 *  - APK 2.0.4 legacy path: the raw sync value passes through unchanged on a
 *    verified main frame (PLAN §6.4 legacy fallback).
 *  - A frame that cannot verify itself (`self !== top` — the raw-html iframe
 *    case; Android injects the bridge into every frame) never invokes a
 *    method and never accepts a reply (PLAN §6.3); with a bridge visible and
 *    no completed modern handshake it gets the static copy + the fixed
 *    update notice via `nativeHandshakeGate()` (PLAN §6.4 — degrades loudly
 *    rather than leaking).
 */
const NATIVE_UPDATE_NOTICE = 'This screen needs the latest app update — update the Voice Inbox app, then reopen it.';
const NATIVE_REPLY_TIMEOUT_MS = 3000; // a ticketed call gives up here; a silent native side must never hang a caller (its own window, not the boot-budget AUTH_OPTIONS_TIMEOUT_MS)
const NATIVE_PROBE = '__viProbe'; // detection form of the adapter: reports shape, never invokes
const nativePendingReplies = new Map(); // nonce → resolver for the pending request
const nativeValueCache = new Map(); // key → last answered ticket value (for sync consumers)
let nativeHandshakeOk = false; // set when a 2.0.5 ticket call completes

/** Document-minted nonce for one pending request (the registry's key). */
function nativeNewNonce() {
  return 'vin-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/** PLAN §6.3: the receiving document verifies itself before invoking or
 *  accepting anything — only the verified main frame qualifies. */
function nativeFrameVerified() {
  try {
    return typeof window !== 'undefined' && window.self === window.top;
  } catch {
    return false;
  }
}

/** The PLAN §6 pin: a ticket is `{ticket, nonce}`, both non-empty strings. */
function isNativeTicket(v) {
  return !!v && typeof v === 'object'
    && typeof v.ticket === 'string' && v.ticket.length > 0
    && typeof v.nonce === 'string' && v.nonce.length > 0;
}

/** Native's answer sink (installed as `__viNativeReply` on the main frame at
 *  first call; native reaches it with evaluateJavascript). A reply for an
 *  unknown nonce, or one arriving at an unverified frame, is dropped. */
function nativeReply(nonce, value) {
  if (!nativeFrameVerified()) return;
  const key = typeof nonce === 'string' ? nonce : String(nonce);
  const resolve = nativePendingReplies.get(key);
  if (typeof resolve !== 'function') return;
  nativePendingReplies.delete(key);
  resolve(value);
}

function nativeBridgeCall(name, args) {
  if (typeof window !== 'object' || !window) return undefined;
  const bridge = window.VoiceInboxNative;
  if (!bridge) return undefined;
  // Detection form (nativeBridgeHas / nativeBridgePresent): reports whether
  // the bridge carries `args[0]` — boolean only, safe from any frame.
  if (name === NATIVE_PROBE) {
    const wanted = args && args[0];
    return wanted ? typeof bridge[wanted] === 'function' : true;
  }
  // PLAN §6.3: only a verified document may invoke a method (or hold a
  // pending request for the reply sink).
  if (!nativeFrameVerified()) return undefined;
  if (typeof bridge[name] !== 'function') return undefined;
  // Install the reply sink BEFORE the call, so native's evaluateJavascript
  // always finds it once the answer exists.
  if (window.__viNativeReply !== nativeReply) {
    try { window.__viNativeReply = nativeReply; } catch { /* frozen window: sink may already be installed */ }
  }
  const nonce = nativeNewNonce();
  let resolveReply;
  const pending = new Promise((resolve) => { resolveReply = resolve; });
  nativePendingReplies.set(nonce, resolveReply); // registered BEFORE the call
  let raw;
  try {
    raw = bridge[name].apply(bridge, (args || []).concat([nonce]));
  } catch (ticketErr) {
    // Arity-strict native side (pre-ticket builds declare fixed-arity
    // methods): retry as the exact legacy call — no trailing nonce. If the
    // method itself is broken this rethrows and reads as a dead bridge.
    try {
      raw = bridge[name].apply(bridge, args || []);
    } catch {
      nativePendingReplies.delete(nonce);
      return undefined;
    }
    nativePendingReplies.delete(nonce);
    return raw;
  }
  // APK 2.0.5 ticket path: the sync return is only the ticket envelope, its
  // nonce echoing ours. The answer arrives on the reply sink, bounded by
  // NATIVE_REPLY_TIMEOUT_MS so a silent native side cannot hang a caller.
  if (isNativeTicket(raw) && raw.nonce === nonce) {
    nativeHandshakeOk = true;
    const answered = Promise.race([
      pending,
      new Promise((resolve) => {
        setTimeout(() => {
          if (nativePendingReplies.get(nonce) === resolveReply) nativePendingReplies.delete(nonce);
          resolve(undefined);
        }, NATIVE_REPLY_TIMEOUT_MS);
      }),
    ]);
    answered.ticket = raw.ticket;
    answered.nonce = raw.nonce;
    return answered;
  }
  // APK 2.0.4 legacy direct-call fallback: the raw sync value passes
  // through; no reply will arrive for this nonce.
  nativePendingReplies.delete(nonce);
  return raw;
}

/** Bridge detection without invoking (contract 13.7 — the wrapper implements
 *  these on NativeBridge.java): rides the adapter's probe form. */
function nativeBridgeHas(name) {
  return nativeBridgeCall(NATIVE_PROBE, [name]) === true;
}

/** True iff a bridge object is visible from this frame at all. */
function nativeBridgePresent() {
  return nativeBridgeCall(NATIVE_PROBE, []) === true;
}

/** PLAN §6.4 handshake gate. Null = proceed as before. Non-null = this frame
 *  sees a bridge it must not touch (raw-html frame, no completed modern
 *  handshake): the caller renders the static copy + the fixed notice. A
 *  verified main frame is never gated — APK 2.0.4 keeps its sync fallback. */
function nativeHandshakeGate() {
  if (!nativeBridgePresent()) return null; // plain web: unchanged
  if (nativeHandshakeOk) return null; // modern handshake completed
  if (nativeFrameVerified()) return null; // main frame: legacy fallback allowed
  return { staticCopy: true, notice: NATIVE_UPDATE_NOTICE };
}

/** Normalize an adapter reply for a SYNC consumer: the legacy value itself,
 *  a previously answered 2.0.5 reply cached under `key`, or `fallback` while
 *  a live ticket is in flight. When the answer lands it is cached (a
 *  no-change answer never re-renders) and `onAnswer` runs once. */
function nativeSyncValue(reply, key, fallback, onAnswer) {
  if (reply === undefined || reply === null) return fallback;
  if (typeof reply.then === 'function') {
    if (nativeValueCache.has(key)) return nativeValueCache.get(key);
    Promise.resolve(reply).then((v) => {
      if (nativeValueCache.get(key) === v) return; // no-change answer: no re-render
      nativeValueCache.set(key, v);
      if (typeof onAnswer === 'function') {
        try { onAnswer(v); } catch { /* the re-render path must not mask the answer */ }
      }
    }).catch(() => { /* a refused answer keeps the fallback */ });
    return fallback;
  }
  return reply;
}

/** Write a ticket-path value into the sync cache directly — a locally known
 *  answer (e.g. the result of a setter) that must not wait for an echo. */
function nativeCacheValue(key, value) {
  nativeValueCache.set(key, value);
}
/* vi-native-adapter:END */

/** Cloud-gateway WP-08 (SPEC contract 13.6), U-AND-ADAPTER (PLAN §6): the
 * Android wrapper no longer hands a session across the bridge synchronously.
 * `nativeSession()` answers with a request ticket only; the session itself
 * arrives as the resolution of this document's pending request (native
 * replies on the main frame). APK 2.0.4 (pre-ticket) still answers with the
 * raw JSON session string — the legacy direct-call fallback. Awaitable now:
 * the modern path resolves asynchronously, bounded by the adapter's reply
 * timeout. A non-empty token that DIFFERS from the stored one is adopted; an
 * empty value and a throwing bridge change nothing. Never throws. */
async function adoptNativeSession() {
  try {
    if (!nativeBridgeHas('nativeSession')) return;
    const reply = nativeBridgeCall('nativeSession', []);
    let raw = '';
    if (reply && typeof reply.then === 'function') raw = await reply; // 2.0.5 ticket path
    else if (typeof reply === 'string') raw = reply; // 2.0.4 legacy fallback
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    const token = typeof parsed.token === 'string' ? parsed.token : '';
    if (token && token !== getToken()) saveSession(token, parsed.tenant_id || '');
  } catch { /* bridge absent or junk: keep the page's own session */ }
}

/** Telegram-elimination WP-02 (SPEC 2.1): the sign-in sheet's Google button.
 * The fetch is a RELATIVE URL — the app's own origin, never the API base —
 * so the server derives the redirect_uri from the Host the browser actually
 * used (localhost and the relay both land right). The button renders
 * ALWAYS; the server decides availability, and every gate miss comes back
 * as plain language on the sheet. */
async function googleSignInStart() {
  try {
    const res = await fetch('/api/v1/auth/sso/google/start');
    if (res.ok) {
      const body = await res.json().catch(() => null);
      if (body && body.ok && body.auth_url) {
        location.href = body.auth_url;
        return;
      }
      showLogin('Google sign-in is not set up on this server yet.');
      return;
    }
    if (res.status === 403) showLogin('This origin is not allowed for sign-in.');
    else if (res.status === 429) showLogin('Too many attempts — try again in a minute.');
    else showLogin('Google sign-in is not set up on this server yet.');
  } catch {
    showLogin('Could not reach the server — check your connection and try again.');
  }
}

function showLogin(message, opts) {
  state.view = 'login';
  stopPolling();
  stopLiveWatch();
  stopAllAudio(); // showLogin is reached directly (session expiry, sign-out), not only through renderView
  if (typeof closeNotesPanel === 'function') closeNotesPanel(); // docked panel must not float over the login screen
  disconnectStream();
  const codeInput = h('input', {
    class: 'field', id: 'pair-code', type: 'text',
    maxlength: '8', autocomplete: 'off', spellcheck: 'false',
    placeholder: '8-character code', 'aria-label': 'Pairing code',
  });
  const noticeEl = message ? h('div', { class: 'notice', 'aria-live': 'polite' }, message) : null;
  // Cloud-gateway WP-08 (SPEC contracts 8 + 7): the primary button depends on
  // what this origin is. Inside the Android WebView the bridge's signIn()
  // hands off natively (the Google row below is NOT rendered — the WebView
  // never loads Google); with a gateway known, the primary button goes to the
  // gateway and the Google button stays as the on-this-server fallback door;
  // otherwise today's sheet, unchanged.
  // Native branch (v248): "Sign in with Google" leads, built inline in the
  // form's children below; the pairing-code field sits behind a small
  // "Use a pairing code instead" button (codeSlot starts empty).
  const nativeMode = nativeBridgeHas('signIn');
  // W6 family parity (non-native branch only): an instance enrolled at the
  // cloud sign-in door with no Google sign-in of its own leads with the door,
  // hides the on-this-server Google button and hides the pairing code behind
  // a small toggle. Everything else renders exactly as before.
  const gatewayOnly = !!(state.authOptions && state.authOptions.gatewayUrl && state.authOptions.directSso === false);
  const codeSlot = h('div', { class: 'login-code-slot' });
  let codeOpen = nativeMode && !!(opts && opts.codeOpen); // v249: a failed code attempt re-opens the sheet with the field showing
  const codeBlock = h('div', { class: 'login-code' },
    codeInput,
    h('div', { class: 'act-row' },
      h('button', { class: 'act act-primary', type: 'submit' }, 'Sign in with code')),
    h('p', { class: 'login-hint' },
      'Type /pair in your assistant chat to get a code. It works once and expires in 10 minutes.'));
  if (codeOpen) codeSlot.replaceChildren(codeBlock);
  let primaryRow;
  if (nativeMode) {
    primaryRow = null;
  } else if (state.authOptions && state.authOptions.gatewayUrl) {
    primaryRow = h('div', { class: 'act-row' },
      h('button', {
        class: 'act act-primary', type: 'button',
        onclick: () => {
          location.href = state.authOptions.gatewayUrl + '/start?return=web'
            + (state.authOptions.instanceId ? '&dest=' + encodeURIComponent(state.authOptions.instanceId) : '');
        },
      }, 'Sign in'));
  } else {
    primaryRow = h('div', { class: 'act-row' },
      h('button', { class: 'act act-primary', type: 'submit' }, 'Sign in'));
  }
  const form = h('form', {
    onsubmit: async (ev) => {
      ev.preventDefault();
      const code = codeInput.value.trim();
      if (!code) return;
      // /pair/exchange is the one pre-auth endpoint: handled with raw fetch so
      // ANY failure code surfaces its error here instead of the 401 → login
      // redirect inside api().
      try {
        const res = await fetch(API + '/pair/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        const body = await res.json().catch(() => null);
        if (res.ok && body && body.ok && body.session_token) {
          saveSession(body.session_token, body.tenant_id);
          history.replaceState({ v: 'list', id: null }, '');
          showList();
        } else {
          if (body && body.error) console.warn('Pairing error:', body.error);
          showLogin('That code did not work — it may be wrong, already used, or expired.', { codeOpen: true });
        }
      } catch {
        showLogin('Could not reach the server — check your connection and try again.', { codeOpen: true });
      }
    },
  },
    noticeEl,
    nativeMode ? h('div', { class: 'act-row' },
      h('button', {
        class: 'act act-primary', type: 'button',
        onclick: () => { nativeBridgeCall('signIn', []); },
      }, 'Sign in with Google')) : (gatewayOnly ? null : codeInput),
    primaryRow,
    nativeMode ? null : (gatewayOnly ? null : h('div', { class: 'act-row' },
      h('button', { class: 'act act-google', type: 'button', onclick: googleSignInStart },
        state.authOptions && state.authOptions.gatewayUrl
          ? 'Sign in with Google on this server'
          : 'Sign in with Google'))),
    nativeMode ? h('p', { class: 'login-hint' }, 'Use your Google account to open your inbox.') : null,
    nativeMode ? h('div', { class: 'act-row' },
      h('button', {
        class: 'act login-code-toggle', type: 'button',
        onclick: () => {
          codeOpen = !codeOpen;
          if (codeOpen) { codeSlot.replaceChildren(codeBlock); codeInput.focus(); } else codeSlot.replaceChildren();
        },
      }, 'Use a pairing code instead')) : (gatewayOnly ? h('div', { class: 'act-row' },
      h('button', {
        class: 'act login-code-toggle', type: 'button',
        onclick: function () {
          codeOpen = !codeOpen;
          if (codeOpen) codeSlot.replaceChildren(codeBlock); else codeSlot.replaceChildren();
        },
      }, 'Use a pairing code instead')) : null),
    (nativeMode || gatewayOnly) ? codeSlot : null,
    nativeMode ? null : (gatewayOnly ? null : h('p', { class: 'login-hint' },
      'Type /pair in your assistant chat to get a code. It works once and expires in 10 minutes.')),
  );
  viewRoot().replaceChildren(h('div', { class: 'login' },
    h('div', { class: 'brand' },
      micMark(24, 'currentColor', 0, 'tone-accent'),
      h('p', { class: 'title' }, 'Voice Inbox')),
    h('p', { class: 'login-hint' }, 'Your assistant — speak or type what you need, and get answers back here.'),
    form));
  if (codeOpen || (!nativeMode && !gatewayOnly)) codeInput.focus();
}

// ---------------------------------------------------------------------------
// Notification deep link (tap opens the thread the notification is about)
// ---------------------------------------------------------------------------

/** Reads and clears a notification deep link: '#c=<conversation id>' or
 * '#sys=<attention item id>' (the System surface's rows, 2026-10-29),
 * written by the Android wrapper's tap intents (and any link that targets
 * them). The fragment is cleared immediately so a later reload never jumps
 * back; returns { conversationId, systemFocusId } — either null when there
 * is no link of that kind. */
function consumeNotificationLink() {
  const conv = /^#c=([A-Za-z0-9_-]+)$/.exec(location.hash || '');
  const sys = /^#sys=([A-Za-z0-9_.-]+)$/.exec(location.hash || '');
  if (location.hash) {
    history.replaceState(null, '', location.pathname + location.search);
  }
  return {
    conversationId: conv ? conv[1] : null,
    systemFocusId: sys ? sys[1] : null,
  };
}

/** The seam the Android wrapper calls when a notification is tapped while the
 * page is already loaded (a cold start goes through the #c= fragment instead,
 * which boot() consumes once the session is ready). Re-opening the
 * conversation already on screen is a no-op. */
window.VIPage = window.VIPage || {};
window.VIPage.openConversation = function (id) {
  const convId = String(id || '');
  if (!convId) return;
  if (state.view === 'conversation' && state.conversationId === convId) return;
  navigate('conversation', convId);
};
/** Notification tap while the page is loaded: land on the System surface with
 *  the item's row highlighted (the #sys= cold-start path's twin). */
window.VIPage.openSystem = function (focusId) {
  navigate('system', String(focusId || '') || null);
};

// ---------------------------------------------------------------------------
// Boot (E23)
// ---------------------------------------------------------------------------

async function boot() {
  clientPerfInit();
  const root = viewRoot();
  if (root) root.className = 'view-root';

  // The app keeps its own place (list/archive/notes offsets, reload place); the browser's
  // per-entry restoration would fight it, since every entry shares one url.
  if (typeof history !== 'undefined' && 'scrollRestoration' in history) {
    try { history.scrollRestoration = 'manual'; } catch { /* read-only here */ }
  }
  window.addEventListener('pagehide', writeReloadPlace);
  for (const evName of ['touchstart', 'wheel', 'keydown', 'mousedown']) window.addEventListener(evName, listPlaceOperatorInput, { passive: true });
  window.addEventListener('popstate', (ev) => {
    renderView((ev.state && ev.state.v) || 'list', (ev.state && ev.state.id) || null);
  });
  splitMedia.addEventListener('change', onSplitViewportChange);
  // vi-6b5433e7a73c: global error hooks feed the diagnostic ring buffer.
  // Plain short phrases only; they never rethrow and never alter any other
  // handler — the browser's own console/unhandled reporting is untouched.
  window.addEventListener('error', (ev) => {
    clientLogFailure('uncaught error ' + String(ev && ev.message ? ev.message : '').slice(0, 120));
  });
  window.addEventListener('unhandledrejection', () => {
    clientLogFailure('unhandled rejection');
  });
  document.addEventListener('visibilitychange', () => applyVisibility(document.hidden));
  // Answer annotations (WP3): selection tracking + the draft sweep arm only
  // where a real document exists — the whole-app vm sandboxes stub window
  // without these APIs (guarded-init form).
  if (typeof document !== 'undefined') {
    document.addEventListener('selectionchange', onSelectionChanged);
    if (typeof sweepAnnDrafts === 'function') sweepAnnDrafts();
  }
  annReapOrphanRecordings(); // IndexedDB rows of swept drafts (WP-A7 m4)
  // Rows never reshuffle under the operator's finger (listRenderHeld).
  window.addEventListener('touchstart', markListInteraction, { passive: true });
  window.addEventListener('wheel', markListInteraction, { passive: true });
  window.addEventListener('scroll', onListScroll, { passive: true });
  if ('serviceWorker' in navigator) {
    // WK-6: record whether a worker already controls this page BEFORE
    // registering — a first-ever activation's controllerchange is not an update.
    setShellControllerHadControl(!!navigator.serviceWorker.controller);
    navigator.serviceWorker.register('sw.js').then((reg) => {
      if (reg) reg.update().catch(() => {});
    }).catch(() => { /* non-secure context */ });
    // vi-7790f35108f8: a shell update that installs while this page runs must
    // not strand the page on pre-update code (the operator then sees newly
    // shipped widget kinds as unsupported-type cards). sw.js always
    // skipWaiting()s and claims, so controllerchange means a new shell took
    // over — reload once, deferred while a recording is in flight. A
    // controllerchange on a page that never had a controller is a first-ever
    // activation, and updateAndReload refuses it (WK-6).
    navigator.serviceWorker.addEventListener('controllerchange', () => updateAndReload(undefined, true));
  }
  // Cloud-gateway WP-08 (SPEC contract 8): BEFORE anything clears the hash —
  // ask the origin what it is, redeem a one-tap pass fragment (#pass=…), and
  // adopt a session the Android wrapper hands over natively. A failed redeem
  // never clears an existing token: with one, boot continues and says so.
  // U-AND-ADAPTER (PLAN §6.4): a bridge seen from a frame that cannot verify
  // itself, with no completed modern ticket handshake, is never invoked —
  // the static copy renders with the fixed update notice instead (degrades
  // loudly, never leaks).
  const nativeGate = nativeHandshakeGate();
  if (nativeGate) {
    viewRoot().replaceChildren(h('div', { class: 'login' },
      h('p', { class: 'login-hint' }, nativeGate.notice)));
    return;
  }
  // The reload place is read AND deleted first (a failed /me, a login screen or a different account
  // signing in must never find it later); it is applied only once /me has succeeded.
  const place = takeReloadPlace();
  await fetchAuthOptions();
  const passResult = await redeemPassFragment();
  await adoptNativeSession();
  if (passResult === 'failed' && !getToken()) {
    showLogin('That sign-in link did not work or has expired. Sign in again.');
    return;
  }
  if (!getToken()) {
    showLogin();
    return;
  }
  const link = consumeNotificationLink();
  try {
    const me = await api('/me');
    state.meRole = me && typeof me.role === 'string' ? me.role : null;
    state.meInstanceLabel = me && typeof me.instance_label === 'string' && me.instance_label ? me.instance_label : null;
    // Where the page was before a reload (pagehide wrote it). A notification deep link always wins.
    const placeUsable = place && !isSplitViewport() && !(link && (link.conversationId || link.systemFocusId));
    history.replaceState({ v: 'list', id: null }, '');
    if (placeUsable) listPlaceSeed(place);
    showList();
    if (passResult === 'failed') showNotice('That sign-in link did not work or has expired.');
    connectStream();
    if (notificationsOn() && state.authOptions.via === 'direct') subscribeWebPush(); // only an affirmatively direct origin subscribes; unknown ⇒ no push this boot (WP-08)
    clientLogBootUpload(); // fire-and-forget — retries a pending diagnostic upload (vi-6b5433e7a73c)
    // A notification tap started the app: land on what the notification was
    // about — a conversation, or the System surface row (a pointer, not a
    // turn: the deep link never injects anything into a conversation).
    // Runs after showList(), so the target sits ON a list entry — its back
    // bar returns to All answers, not out of the app.
    if (link && link.conversationId) navigate('conversation', link.conversationId);
    else if (link && link.systemFocusId) navigate('system', link.systemFocusId);
    else if (placeUsable && place.v !== 'list') navigate(place.v, place.id);
  } catch (e) {
    // 401 already routed to the login view; any other failure (server down)
    // must not leave a blank page either.
    if (!e || e.status !== 401) {
      showLogin('Could not reach the server — check your connection and try again.');
    }
  }
}

boot();
