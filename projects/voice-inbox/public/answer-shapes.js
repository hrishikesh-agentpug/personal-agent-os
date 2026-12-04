'use strict';

/**
 * Voice Inbox answer shape layer (2026-09-11, vi-35a4487d5c04).
 *
 * PURE string logic: no DOM, no storage, no timers. This file is evaluated by
 * src/tests/answer-shapes.test.ts with the DOM globals shadowed to undefined,
 * and it must keep working exactly there. app.js consumes splitAnswerBlocks +
 * classifyBlock (+ the two diagnostics helpers) as globals; index.html loads
 * this file BEFORE app.js (both defer). The enumerator rule below mirrors
 * app.js's findEnumerators() — which stays byte-untouched — and the test pins
 * both the exact regex text and its behavior; do not reformat it.
 */

/** \r\n and lone \r normalize to \n at every entry point, so line logic
 *  never sees a carriage return (Windows paste paths, mixed editors). */
function normalizeAnswerText(text) {
  return String(text == null ? '' : text).replace(/\r\n?/g, '\n');
}

/** Blank-line paragraph split — the same rule app.js's paragraphs() uses. */
function answerParagraphs(text) {
  return normalizeAnswerText(text).split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p.length > 0);
}

/**
 * Enumerator match — mirrors app.js's findEnumerators() exactly:
 * `1)`, `1.`, `-`, `•` or `*` counts only at the start of the text or
 * immediately after sentence punctuation (. ! ? :) plus whitespace, and only
 * when followed by whitespace itself — this is what keeps "about 13 km" or
 * "6:30-7:30 PM" from being mistaken for a list marker. (\s matches \n, so
 * "…itself:\n1) …" and "…cookies.\n2) …" both mark: multi-item numbered
 * lists keep promoting. A single mid-prose mark never promotes.)
 */
function answerEnumerators(text) {
  const re = /(?:^|(?<=[.!?:]\s))(?:(\d{1,3})[.)]|[-•*])\s+/g;
  const out = [];
  let m;
  while ((m = re.exec(text))) out.push({ start: m.index, end: re.lastIndex, ordered: m[1] !== undefined });
  return out;
}

/** The ≥2-mark list split — mirrors app.js's splitList() exactly. */
function answerSplitList(text) {
  const marks = answerEnumerators(text);
  if (marks.length < 2) return null;
  const ordered = marks[0].ordered;
  const lead = text.slice(0, marks[0].start).trim();
  const items = marks
    .map((mk, i) => text.slice(mk.end, i + 1 < marks.length ? marks[i + 1].start : text.length).trim())
    .filter((s) => s.length > 0);
  return items.length >= 2 ? { lead, items, ordered } : null;
}

/**
 * Line-start dash item: `- ` at column 0 of its line. DASH ONLY here — digit
 * markers get their own, stricter route (answerLineDigitSplit, >=2 marks
 * required) since a single line-start digit reads as prose far more often
 * than a single dash does. Never mid-line, never indented, and a missing
 * space ("-5 degrees") is not an item. `•` and `*` at a line start
 * deliberately stay prose and land in the looksStructured backlog instead.
 */
const ANSWER_LINE_DASH_ITEM_RE = /^-\s/;

/**
 * Indented dash item: `  - ` — any leading space/tab run plus dash. DASH ONLY,
 * same strictness as the column-0 rule (`•`/`*` indented stay prose). These
 * are SUB-items of the current item (vi-695d2f20baa8), never folds; an
 * indented-only run of >=2 promotes as a flat list.
 */
const ANSWER_LINE_INDENTED_DASH_ITEM_RE = /^[ \t]+-\s/;

/**
 * The introduced-bullet rule (Warmup/Main/Cooldown in the Strava corpus):
 * the run of line-start dash items — ONE is enough, with or without a lead —
 * promotes the block to an unordered list. Text before the first dash line is
 * the lead; any non-dash line after the first item folds into the last item
 * or sub (the same accepted mechanical shape splitList has for trailing
 * prose). Nested sub-items (vi-695d2f20baa8): an indented dash line under a
 * column-0 item becomes that item's sub — items then carry
 * `{ text, subs: [...] }` objects; with NO column-0 item, an indented run of
 * >=2 promotes as a flat single-level list of plain strings; with no
 * indented dash lines at all, items stay plain strings (byte-identical to
 * the pre-nesting shape, which keeps every corpus pin green). A single
 * indented dash line alone is still prose (>=2 marks required, like every
 * other list route).
 */
function answerLineDashSplit(para) {
  const lines = para.split('\n');
  let firstIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (ANSWER_LINE_DASH_ITEM_RE.test(lines[i]) || ANSWER_LINE_INDENTED_DASH_ITEM_RE.test(lines[i])) { firstIdx = i; break; }
  }
  if (firstIdx === -1) return null;
  const lead = lines.slice(0, firstIdx).join('\n').trim();
  const items = []; // internally { text, subs } — flattened to strings on return
  let hasTop = false; // a column-0 item exists
  let lastTarget = 'item'; // where a continuation line folds: 'item' | 'sub'
  for (let i = firstIdx; i < lines.length; i++) {
    const line = lines[i];
    if (ANSWER_LINE_DASH_ITEM_RE.test(line)) {
      hasTop = true;
      lastTarget = 'item';
      items.push({ text: line.replace(ANSWER_LINE_DASH_ITEM_RE, '').trim(), subs: [] });
    } else if (ANSWER_LINE_INDENTED_DASH_ITEM_RE.test(line)) {
      const subText = line.replace(ANSWER_LINE_INDENTED_DASH_ITEM_RE, '').trim();
      if (hasTop) {
        lastTarget = 'sub';
        items[items.length - 1].subs.push(subText);
      } else {
        lastTarget = 'item'; // flat promotion: the indented run IS the list
        items.push({ text: subText, subs: [] });
      }
    } else if (items.length) {
      const last = items[items.length - 1];
      if (lastTarget === 'sub' && last.subs.length) last.subs[last.subs.length - 1] += '\n' + line.trim();
      else last.text += '\n' + line.trim();
    }
  }
  if (!items.length) return null;
  const anySubs = items.some((it) => it.subs.length > 0);
  if (hasTop && anySubs) return { lead, items, ordered: false };
  const flat = items.map((it) => it.text);
  if (!hasTop && flat.length < 2) return null; // a lone indented dash stays prose
  return { lead, items: flat, ordered: false };
}

/**
 * Line-start numbered item: `\d{1,3}[.)]` at column 0 of its line, followed
 * by whitespace. Digit-only mirror of the dash rule above, added because the
 * enumerator regex's `(?<=[.!?:]\s)` lookbehind only recognizes item 2+ when
 * the PRECEDING item ends in sentence punctuation — a short, phrase-style
 * numbered list ("1. Buy milk" / "2. Walk the dog", no trailing periods)
 * never reaches 2 marks there and fell through to prose, unlike an
 * equivalent dash list which promotes regardless of punctuation. Requires
 * >=2 line-start marks (not "one is enough" like the dash rule): a single
 * "1) ..." line reads as a mid-prose aside far more often than a single dash
 * does (SINGLE_NUMBERED_ALONE anti-regression).
 */
const LINE_DIGIT_ITEM_RE = /^\d{1,3}[.)]\s/;

function answerLineDigitSplit(para) {
  const lines = para.split('\n');
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    if (LINE_DIGIT_ITEM_RE.test(lines[i])) starts.push(i);
  }
  if (starts.length < 2) return null;
  const firstIdx = starts[0];
  const lead = lines.slice(0, firstIdx).join('\n').trim();
  const items = [];
  for (let i = firstIdx; i < lines.length; i++) {
    if (LINE_DIGIT_ITEM_RE.test(lines[i])) items.push(lines[i].replace(LINE_DIGIT_ITEM_RE, '').trim());
    else if (items.length) items[items.length - 1] += '\n' + lines[i].trim();
  }
  return items.length >= 2 ? { lead, items, ordered: true } : null;
}

/** A table row line: starts AND ends with `|` after trim. */
function isTableRowLine(line) {
  const t = line.trim();
  return t.length >= 2 && t.startsWith('|') && t.endsWith('|');
}

/** A row line under the RELAXED GFM rule (vi-1523ed6349b3): leading pipe
 *  required, trailing pipe optional — GFM rows may drop it, and a real card's
 *  last row did, dropping its whole table to raw prose. At least one internal
 *  separator (≥2 `|`) keeps a lone "| x" line out. The strict rule above is a
 *  subset, so every previously accepted row stays accepted. */
function isRelaxedTableRowLine(line) {
  const t = line.trim();
  return t.startsWith('|') && (t.match(/\|/g) || []).length >= 2;
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/** A `|---|:-:|----|` separator row: every cell is only dashes/colons
 *  (≥2 dashes each). A malformed separator simply means "no header". */
function isTableSeparatorLine(line) {
  const cells = splitTableRow(line);
  return cells.length >= 1 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

/**
 * Table detection over a paragraph's non-empty lines (vi-1523ed6349b3).
 * A separator (`|---|---|`) row anchors a REAL table wherever it sits: the
 * line directly above it (when itself a relaxed row) is the header, and the
 * run of relaxed rows from there extends while the lines keep qualifying.
 * Non-row lines BEFORE the span become `lead`, lines AFTER become `rest`
 * (both optional — a pure table sets neither), so a mixed prose/table block
 * renders BOTH halves instead of falling back to raw markdown. Without any
 * separator row, the strict rule stays: EVERY line must start AND end with
 * `|` (the relaxed rule alone could mistake `|x| = 2` math prose for rows),
 * and a separator with no rows under it anchors nothing.
 * Returns the table shape, or null when no table qualifies.
 */
function classifyTableLines(nonEmpty) {
  if (nonEmpty.length < 2) return null;
  const sepIdx = nonEmpty.findIndex(isTableSeparatorLine);
  if (sepIdx === -1) {
    if (!nonEmpty.every(isTableRowLine)) return null;
    return { kind: 'table', header: null, rows: nonEmpty.map(splitTableRow) };
  }
  const hasHeader = sepIdx >= 1 && isRelaxedTableRowLine(nonEmpty[sepIdx - 1]);
  const start = hasHeader ? sepIdx - 1 : sepIdx;
  let end = sepIdx + 1;
  while (end < nonEmpty.length && isRelaxedTableRowLine(nonEmpty[end])) end += 1;
  if (end === sepIdx + 1 && !hasHeader) return null; // a lone separator anchors nothing
  const shape = {
    kind: 'table',
    header: hasHeader ? splitTableRow(nonEmpty[sepIdx - 1]) : null,
    rows: nonEmpty.slice(sepIdx + 1, end).map(splitTableRow),
  };
  if (start > 0) shape.lead = nonEmpty.slice(0, start).join('\n');
  if (end < nonEmpty.length) shape.rest = nonEmpty.slice(end).join('\n');
  return shape;
}

/**
 * Classify one blank-line paragraph. Ordered detection, first match wins:
 * label-value → table → heading → list → prose.
 */
function classifyBlock(para) {
  const text = normalizeAnswerText(para);
  if (!text.trim()) return { kind: 'prose' };
  const lines = text.split('\n');
  const firstTrim = lines[0].trim();

  // label-value: the first line ends with `:` (trailing spaces allowed) and a
  // non-empty body follows — but a heading line, a table row line, or a line
  // that is ITSELF an item mark (vi-695d2f20baa8: `- **Target Workloads**:` +
  // indented sub-items hijacked the block into label-value, printing the raw
  // dash and asterisks) is never a label — those classifiers own their shapes.
  if (lines.length >= 2 && firstTrim.endsWith(':') &&
      !/^#{1,6}\s/.test(firstTrim) && !isTableRowLine(lines[0]) &&
      !/^[-•*]\s/.test(firstTrim) && !/^\d{1,3}[.)]\s/.test(firstTrim)) {
    const body = lines.slice(1).join('\n').trim();
    if (body) return { kind: 'label-value', label: firstTrim, body };
  }

  // table: separator-anchored extraction over relaxed GFM rows
  // (classifyTableLines above — mixed prose/table blocks split into lead +
  // table + rest instead of falling back to raw markdown); no separator at
  // all means the strict every-line rule. Classify never drops a line:
  // whatever the table does not own rides in lead/rest.
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const table = classifyTableLines(nonEmpty);
  if (table) return table;

  // heading: the existing rule — leading #{1,6} on the first line.
  const heading = /^#{1,6}\s+(.+)$/.exec(firstTrim);
  if (heading) {
    return { kind: 'heading', text: heading[1], rest: lines.slice(1).join('\n').trim() };
  }

  // list — (a) line-start dash items FIRST (see answerLineDashSplit): a
  // literal line-start `- ` is unambiguous, and checking it ahead of the
  // enumerator route avoids t-311/D2 — when a bold-label lead line ends in
  // `**` (never matches the enumerator lookbehind) but item 1 ends in
  // sentence punctuation, the enumerator route used to find marks starting
  // at item 2, silently folding the label AND item 1 into `lead` with a
  // literal `- ` still embedded in it; (b) the existing ≥2-enumerator rule,
  // exactly as app.js has it; (c) line-start numbered items (see
  // answerLineDigitSplit) — a lone "1) …" line still stays prose since that
  // route also needs >=2 marks.
  const viaLineDash = answerLineDashSplit(text);
  if (viaLineDash) return { kind: 'list', lead: viaLineDash.lead, items: viaLineDash.items, ordered: false };
  const viaEnumerators = answerSplitList(text);
  if (viaEnumerators) return { kind: 'list', lead: viaEnumerators.lead, items: viaEnumerators.items, ordered: viaEnumerators.ordered };
  const viaLineDigit = answerLineDigitSplit(text);
  if (viaLineDigit) return { kind: 'list', lead: viaLineDigit.lead, items: viaLineDigit.items, ordered: true };

  return { kind: 'prose' };
}

const LOOKS_ITEM_RE = /^(?:[-*]\s|\d{1,3}[.)](?:\s|$))/;

/**
 * True when a PROSE-classified block still shows structure the typed
 * components did not capture — this is the registration trigger: the block
 * renders as prose, but its shape lands in the vi.answer-shapes backlog.
 * ≥2 non-empty lines AND any of: ≥2 lines ending `:`; ≥30% of lines starting
 * an item marker; ≥2 indented (space/tab at column 0) non-empty lines; ≥2
 * lines containing 3+ `|`.
 */
function looksStructured(para) {
  const text = normalizeAnswerText(para);
  const rawLines = text.split('\n');
  const lines = rawLines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length < 2) return false;
  const n = lines.length;
  if (lines.filter((l) => l.endsWith(':')).length >= 2) return true;
  const itemStarts = lines.filter((l) => LOOKS_ITEM_RE.test(l)).length;
  if (itemStarts > 0 && itemStarts * 10 >= n * 3) return true;
  const indented = rawLines.filter((l) => l.trim().length > 0 && /^[ \t]/.test(l)).length;
  if (indented >= 2) return true;
  const pipey = lines.filter((l) => (l.match(/\|/g) || []).length >= 3).length;
  return pipey >= 2;
}

/**
 * Structural signature of one paragraph, derived ONLY from per-line shape:
 * C = code-ish (≥4-space indent), T = pipey (≥3 `|` in the line), I = item-ish
 * (line-start `- `/`* `/`• ` or digits + `.`/`)`), L = label-ish (ends `:`),
 * P = plain. Precedence per line: C, then T, then I, then L, then P. The
 * bucket sequence is run-length collapsed and `|`-joined: "L1|P2|I1". Two
 * paragraphs with the same shape produce the same fingerprint regardless of
 * wording. Empty input → "".
 */
function shapeFingerprint(para) {
  const text = normalizeAnswerText(para);
  const rawLines = text.split('\n').filter((l) => l.trim().length > 0);
  const buckets = rawLines.map((raw) => {
    const line = raw.trim();
    if (/^[ \t]{4,}\S/.test(raw)) return 'C';
    if ((line.match(/\|/g) || []).length >= 3) return 'T';
    if (/^(?:[-*•]\s|\d{1,3}[.)](?:\s|$))/.test(line)) return 'I';
    if (line.endsWith(':')) return 'L';
    return 'P';
  });
  let out = '';
  let run = 0;
  let prev = '';
  for (const b of buckets) {
    if (b === prev) {
      run += 1;
    } else {
      if (run > 0) out += (out ? '|' : '') + prev + run;
      prev = b;
      run = 1;
    }
  }
  if (run > 0) out += (out ? '|' : '') + prev + run;
  return out;
}

/**
 * Ordered answer blocks. Fenced ``` runs, :::raw-html runs and :::img markers
 * are extracted FIRST (a fence may span blank lines; :::img is a single-line
 * marker), then the remainder splits into blank-line paragraphs.
 *   { kind: 'code', lang, code }  |  { kind: 'draft', raw }  |
 *   { kind: 'raw-html', html }  |
 *   { kind: 'attach-image', name }  |  { kind: 'text', text }
 * ``` fence rules: opening = a line starting with ``` at column 0; the rest of
 * that line is the language tag (may be empty). Closing = a line matching
 * /^```\s*$/ (bare backticks, trailing spaces allowed). An UNTERMINATED fence
 * takes the rest of the text as code and ends the block list. A ``` that is
 * not at a line start is inline text, never a fence.
 * :::raw-html fence rules (2026-09-14, the free-form lane — operator freedom
 * architecture): opening = the EXACT line /^:::raw-html\s*$/ at column 0 (no
 * language-tag variant — the marker is one fixed word); closing = /^:::\s*$/
 * (bare triple colon, trailing spaces allowed); the body is the model's HTML,
 * kept verbatim. An unterminated raw-html fence takes the rest of the text as
 * html and ends the block list, exactly like an unterminated ``` fence. The
 * renderer routes a raw-html block to a sandboxed iframe (app.js
 * renderRawHtmlBlock); everything around it renders normally.
 * :::img marker rules (2026-10-30, inline attachment images): opening = a line
 * matching /^:::img\s+(\S.*?)\s*$/ at column 0 (the capture group 1 is the
 * attachment name, trimmed). No closing fence, no body. A bare `:::img` with no
 * name stays ordinary text. The renderer fetches the attachment via authenticated
 * blob URL and inlines it (app.js renderAttachImageBlock).
 * Draft fence rules (2026-11-13, vi-ee73e9e0c6e4): a standalone rule line (/^-{3,}\s*$/) opens a draft region that closes at the NEXT standalone rule line; the inner lines become one { kind: 'draft', raw } block, raw kept verbatim (outer blank lines trimmed). A rule with no closing partner, or a region that trims to empty, stays ordinary text. Rules inside ``` or :::raw-html fences were already extracted and can never delimit.
 */
/** A standalone horizontal-rule line opens/closes a draft region (see the
 *  splitAnswerBlocks doc). 3+ hyphens, nothing else on the line. */
const ANSWER_RULE_RE = /^-{3,}\s*$/;

function splitAnswerBlocks(text) {
  const src = normalizeAnswerText(text);
  const lines = src.split('\n');
  const blocks = [];
  let buf = [];
  let i = 0;
  const flushText = () => {
    const paraText = buf.join('\n');
    buf = [];
    for (const p of answerParagraphs(paraText)) blocks.push({ kind: 'text', text: p });
  };
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flushText();
      const lang = line.slice(3).trim();
      const codeLines = [];
      i += 1;
      let closed = false;
      while (i < lines.length) {
        if (/^```\s*$/.test(lines[i])) { closed = true; i += 1; break; }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') });
      if (!closed) return blocks;
    } else if (/^:::raw-html\s*$/.test(line)) {
      flushText();
      const htmlLines = [];
      i += 1;
      let closed = false;
      while (i < lines.length) {
        if (/^:::\s*$/.test(lines[i])) { closed = true; i += 1; break; }
        htmlLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ kind: 'raw-html', html: htmlLines.join('\n') });
      if (!closed) return blocks;
    } else if (ANSWER_RULE_RE.test(line)) {
      let j = i + 1;
      while (j < lines.length && !ANSWER_RULE_RE.test(lines[j])) j += 1;
      const inner = lines.slice(i + 1, j).join('\n').trim();
      if (j < lines.length && inner) {
        flushText();
        blocks.push({ kind: 'draft', raw: inner });
        i = j + 1;
      } else {
        buf.push(line);
        i += 1;
      }
    } else {
      const imgMatch = line.match(/^:::img\s+(\S.*?)\s*$/);
      if (imgMatch) {
        flushText();
        blocks.push({ kind: 'attach-image', name: imgMatch[1].trim() });
        i += 1;
      } else {
        buf.push(line);
        i += 1;
      }
    }
  }
  flushText();
  return blocks;
}

// ---------------------------------------------------------------------------
// Raw-html frame (2026-09-14, the free-form lane): PURE builders for the
// sandboxed iframe app.js renders a raw-html block into. The frame document
// (rawHtmlFrameDocument: dns-prefetch-off meta + CSP meta + base style, body
// = the model's HTML link-stripped, otherwise VERBATIM — never escaped, it IS
// html) rides to the iframe by GET /frames/raw
// (server.ts + frame-route.ts): base64url-encoded into the query, served
// with the WebRTC exit guard head injected SERVER-SIDE (round 4 — the guard
// byte-budget no longer eats the route payload) under the route's OWN
// inline-only CSP RESPONSE header. That header
// is the whole point — a srcdoc frame inherits the app page's shell CSP
// (index.html, default-src 'self'), which a frame meta can only tighten, so
// inline styles/scripts stayed inert; the route's header lets the model's
// dynamism actually run while default-src 'none' forbids every subresource
// load (it does not stop a document sending data, so the address carries a
// frame ticket, never a session). Over the encoded budget rawHtmlFrameSrc
// returns null and the caller falls back to the srcdoc render (rawHtmlFrameSrcdoc
// — the same document with the guard INLINE, structure
// only — the meta CSP keeps it inert under the shell policy) with a
// plain-language notice; the same fallback shows when no ticket arrives. No
// external fonts/scripts/images either way.
// ---------------------------------------------------------------------------

/** The frame's own policy: inline style/script only, no subresource loads. */
const RAW_FRAME_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'";

/** Minimal in-frame base: follow the system scheme, transparent background so
 *  the app's surface shows through, readable text either way. */
const RAW_FRAME_BASE_CSS =
  ':root{color-scheme:light dark}' +
  'html,body{margin:0;background:transparent;color:canvastext;' +
  'font:14px/1.5 system-ui,sans-serif}';

/** A raw-html block occupies its fixed-height frame, ~12 rendered lines at
 *  the same estimate the other shapes use — two frames tier, one does not. */
const RAW_HTML_ESTIMATE_LINES = 12;

// WebRTC + dns-prefetch + nested-frame exit guard (2026-11-27, U-EXFIL
// ⚑U-DEC-1 options 1+2 + the round-2 ruling 03:11Z, binding): the route's
// inline-script CSP lets model scripts RUN, and a card payload demonstrably
// reached a loopback STUN/TURN collector (RTCPeerConnection ICE USERNAME
// rides inside the sandbox), while frame-injected prefetch-family <link>
// tags fire speculative DNS resolution beacons. Round 1 measured (REPORT §8)
// that every child iframe of the sandboxed frame is a FRESH OPAQUE origin —
// no frame-level script can neuter a child realm, and child/grandchild legs
// kept exfiltrating — so the round-2 ruling forbids nested browsing contexts
// in raw-html cards outright: the builder strips every nested-frame element
// (stripNestedFrames, below) and the guard blocks runtime creation in the
// frame realm. The guard is prepended as the FIRST head script of EVERY
// frame document (both render paths — the /frames/raw route encode and the
// srcdoc fallback — share this single builder), so it executes before any
// model HTML parses. Its body is one per-realm installer G(W), applied to
// the top window (and written to apply inductively to any same-origin child
// realm it can reach — still dead code on Chrome 158 opaque-origin
// children). Per realm G: (1) kill() freezes the five WebRTC constructors as
// non-writable/non-configurable own traps AND re-defines the realm
// prototype's accessor the same way; (2) the contentWindow/contentDocument
// getters of HTMLIFrameElement/HTMLFrameElement are hooked (frozen) to
// install a reachable child realm's kit at the moment of access; (3) ROUND-2
// runtime nested-frame block: createElement/createElementNS THROW for the
// seven names — patched on the DOCUMENT CLASS prototype (not the instance),
// because a post-doc.open() document is a NEW object of the same class
// and instance-level traps die on the write-after-load reset; the
// string-taking insertion APIs sanitize their string as the PRIMARY layer
// (innerHTML/outerHTML setters, insertAdjacentHTML, setHTML/setHTMLUnsafe,
// Range.createContextualFragment, DOMParser.parseFromString for html types,
// doc.write/writeln); insertion methods DEEP-SCRUB their arguments
// (template-content clones); doc.open() re-arms the per-document
// backstops (MutationObserver sweep that REMOVES any nested-frame element
// still materializing + the capture-phase load killer + the initial sweep)
// on the NEW document; the same surface still defangs prefetch-family
// <link rel=…> ELEMENTS — the createElement-injected beacons the builder
// strip cannot see (x-dns-prefetch-control alone does not stop them,
// measured); stylesheet/icon links survive; honest cards are untouched
// (measured in-frame every run). ROUND-3 (2026-11-27 ruling 04:27Z): the
// verify lane measured that NAVIGATION ATTEMPTS — anchor click, meta
// refresh — fire a REAL resolver request (speculative preconnect) before
// CSP refuses the navigation, so the builder drops refresh metas and moves
// href/ping/action/formaction into inert data-vi-* twins (stripNavBeacons,
// below; a hash-only href stays a LIVE fragment link on the PARSER paths —
// builder strip, element sweep, click listener — because fragment
// navigation never touches the network and killing in-page anchors would
// be the visible honest-card change the ruling's premise excludes), and
// the guard preventDefaults capture-phase click/auxclick/submit
// (fragment-only anchors exempt), makes click()/submit()/requestSubmit()
// frozen no-ops, routes the href/ping/action/formAction IDL setters and
// setAttribute/setAttributeNS into the same twins (script-created hrefs
// move even when hash-only), and its string sanitizers + MO sweep
// (attributeFilter now covers the nav attributes) apply the same rewrite —
// setAttributeNode is closed by the MO attribute backstop. Location itself
// is UNFORGEABLE (the ruling says do not try): location.href/assign/
// replace are a measured residual.
// Every step is individually try/catch'd and
// every patch lands FROZEN (non-configurable, non-writable — the ruling's
// anti-tamper clause); re-entry is refused when the realm's own
// RTCPeerConnection trap already exists. The guard never names the DOM
// globals with dotted member access because this file stays DOM-free by its
// own purity pin — bracket access keeps that pin true.
// ROUND-4 (2026-11-27 ruling 05:27Z, binding): the guard STOPPED riding
// the frame document — three guard rounds grew it to ~7.4 KB, and every byte
// of it rode the base64url budget of EVERY frame document, collapsing the
// honest-card live-route boundary 8658 → 5646 → 3935 → ~1242 raw chars (real
// cards above that fell to the inert srcdoc fallback). Now only the srcdoc
// fallback embeds RAW_FRAME_GUARD inline (rawHtmlFrameSrcdoc — no URL budget
// there); the /frames/raw route payload (rawHtmlFrameDocument) is guard-free
// and the SERVER injects the guard head when it serves (frame-route.ts
// injectFrameGuard, after ticket verification — the ticket still binds the
// exact d the client sent). ONE guard text, TWO pinned copies: this string
// (client srcdoc path) and public/frame-guard.js (the canonical file the
// server reads at startup) — twin-pinned byte-equal by answer-shapes.test.ts
// AND by frame-route.test.ts's served==srcdoc pin. The round-1..3 model-html
// STRIPS stay in the builder (they only shrink d).
// Written compactly: the copy that stays in the srcdoc fallback rides NO URL
// budget (srcdoc is client-built, not addressed).
const RAW_FRAME_GUARD =
  // GENERATED from public/frame-guard.js (round-8 2026-11-27, generator
  // guard8-install): the ONE canonical guard text, mirrored byte-exactly
  // for the srcdoc fallback — the twin pin fails if these copies drift.
  // Round 8: every pin/wrap lands on EVERY prototype level that owns the
  // member (the F5 captured-native bypass is closed at every level).
  "(function(){try{function G(W){try{var D=W.document;if(!D)return;var R=[\"RTCPeerConnection\",\"webkitRTCPeerConnection\",\"RTCDataChannel\",\"RTCIceCandidate\",\"RTCSessionDescription\"],FR=[\"iframe\",\"frame\",\"frameset\",\"object\",\"embed\",\"portal\",\"fencedframe\"],S=FR.join(\",\"),CW=\"contentWindow\",CD=\"contentDocument\",DV=\"defaultView\";var NL=[\"href\",\"ping\",\"action\",\"formaction\"],AT={a:1,area:1,form:1,button:1,input:1};var PFR=/dns-prefetch|preconnect|prefetch|prerender|preload/i,RLM=W.WeakMap?new W.WeakMap():null;function rf(s){try{return PFR.test(String(s))}catch(e){}return !1}function rsh(v){try{return /^\\s*refresh\\s*$/i.test(String(v))}catch(e){}return !1}function lon(s){try{var x=String(s).toLowerCase(),c=x.indexOf(\":\");return c>=0?x.slice(c+1):x}catch(e){return \"\"}}function ct(v,t){return (\" \"+v+\" \").indexOf(\" \"+t+\" \")>=0}function GA(el,n,v){try{n=lon(n);if(n==\"httpequiv\")n=\"http-equiv\";var t=lon(el&&el.tagName);if(t==\"link\"){if(n==\"rel\")return rf(v)?\"data-vi-rel\":null;if(n==\"href\"||n==\"as\")return rf(el.getAttribute&&el.getAttribute(\"rel\"))?\"data-vi-\"+n:null}else if(t==\"meta\"){if(n==\"http-equiv\")return rsh(v)?\"data-vi-http-equiv\":null;if(n==\"content\")return rsh(el.getAttribute&&el.getAttribute(\"http-equiv\"))?\"data-vi-content\":null}}catch(e){}return null}function bl(a){try{var n=lon(a.name);if(n==\"rel\"&&rf(a.value))return !0;if(n==\"http-equiv\"&&rsh(a.value))return !0}catch(e){}return !1}function GP(p,n){var L=CH(p);for(var li=0;li<L.length;li++)(function(p){try{var d=OD(p,n);if(!d||!d.get||!d.set||!d.configurable)return;var g=d.get,s=d.set;Object.defineProperty(p,n,{configurable:!1,enumerable:d.enumerable,get:g,set:function(v){var inr=GA(this,n,v);if(inr){try{this.setAttribute(inr,String(v))}catch(e){}return}return s.call(this,v)}})}catch(e){}})(L[li])}function RLg(g){return function(){var L;try{L=g.call(this)}catch(e){return}try{if(RLM){var c0=RLM.get(L);if(c0)return c0}var P=new W.Proxy(L,{get:function(t,k){if(k==\"add\"||k==\"replace\"||k==\"toggle\"){return function(){var cur=\"\";try{cur=t.value}catch(e){}var q=[].slice.call(arguments);if(k==\"replace\"){if(rf(q[1]))return;return t.replace.call(t,q[0],q[1])}if(k==\"toggle\"){if(q[1]===!1||ct(cur,String(q[0])))return t.toggle.apply(t,q);if(rf(cur?cur+\" \"+q[0]:String(q[0])))return !1;return t.toggle.apply(t,q)}var nv=cur,i;for(i=0;i<q.length;i++)if(!ct(nv,String(q[i])))nv=nv?nv+\" \"+q[i]:String(q[i]);if(rf(nv))return;return t.add.apply(t,q)}}var v=t[k];return typeof v==\"function\"?v.bind(t):v},set:function(t,k,v){if(k==\"value\"){if(rf(v))return !0}t[k]=v;return !0}});if(RLM)RLM.set(L,P);return P}catch(e){return L}}}function TA(f){return function(){var a=[].slice.call(arguments);try{if(!(a.length>1&&a[1]===!1)){var inr=GA(this,a[0],\"\");if(inr)return !1}}catch(e){}return f.apply(this,a)}}function ND(f){return function(){try{if(bl(arguments[0]))return null}catch(e){}return f.apply(this,arguments)}}function AGp(g){return function(){var m;try{m=g.call(this)}catch(e){return}try{var el=this;if(RLM){var c0=RLM.get(m);if(c0)return c0}var P=new W.Proxy(m,{get:function(t,k){if(k==\"setNamedItem\"||k==\"setNamedItemNS\"){return function(a){try{var inr=a&&GA(el,a.name,a.value);if(inr)return null}catch(e){}return t[k].call(t,a)}}var v=t[k];return typeof v==\"function\"?v.bind(t):v}});if(RLM)RLM.set(m,P);return P}catch(e){return m}}}function al(t,n){return !!AT[t]&&NL.indexOf(n)>=0}var MR=new RegExp(\"<meta\\\\b[^>]*>\",\"gi\"),AR=new RegExp(\"<(a|area|form|button|input)\\\\b([^>]*)>\",\"gi\"),NA=new RegExp(\"(\\\\s)(href|ping|action|formaction)(\\\\s*=\\\\s*(?:\\\"[^\\\"]*\\\"|'[^']*'|[^\\\\s>]+))\",\"gi\");/* vi-scan:begin — ONE quote-aware HTML tag scanner shared byte-exactly by\n * public/answer-shapes.js's builder strips and public/frame-guard.js's string\n * sanitizer (the vi-scan twin pin in answer-shapes.test.ts fails if the two\n * copies drift). U-EXFIL round 6 (2026-11-27 ruling 11:28Z): the round-5\n * verify's F3 bypass — every `[^>]*` tag regex ends a tag at the first raw\n * `>`, while the browser tokenizer keeps reading through \"…\", '…' and\n * unquoted attribute values, so `<link href=\"//h/a>b\" rel=preconnect>`\n * passed both layers and resolved the host on the guarded build. This\n * scanner implements the tokenizer's tag states: a `>` inside a quoted or\n * unquoted value never ends a tag, a quote inside an unquoted value is a\n * value character, a quote in a name position is a name character, and\n * attribute values are entity-decoded (numeric references always, the named\n * table below with the required semicolon) before the prefetch/refresh token\n * tests — the parser's own view of the html. Pure string work: no DOM, no\n * regex on tag extents, byte-preserving everywhere outside a matched tag. */\nfunction viDecEnt(v) {\n  v = String(v);\n  if (v.indexOf('&') < 0) return v;\n  return v.replace(/&#[xX][0-9a-fA-F]+;?|&#[0-9]+;?|&[a-zA-Z][a-zA-Z0-9]*;/g, function (m) {\n    if (m.charAt(1) === '#') {\n      var body = m.slice(2), num = (body.charAt(0) === 'x' || body.charAt(0) === 'X')\n        ? parseInt(body.slice(1), 16) : parseInt(body, 10);\n      if (isNaN(num) || num <= 0 || num > 0x10ffff || (num >= 0xd800 && num <= 0xdfff)) return '�';\n      return String.fromCodePoint(num);\n    }\n    var nm = m.slice(1, -1);\n    return Object.prototype.hasOwnProperty.call(VI_NAMED, nm) ? VI_NAMED[nm] : m;\n  });\n}\nvar VI_NAMED = { 'amp': '&', 'AMP': '&', 'lt': '<', 'LT': '<', 'gt': '>', 'GT': '>',\n  'quot': '\"', 'QUOT': '\"', 'apos': \"'\", 'nbsp': ' ', 'NewLine': '\\n', 'Tab': '\\t',\n  'sol': '/', 'bsol': '\\\\', 'dash': '–', 'hyphen': '‐', 'colon': ':', 'semi': ';',\n  'equals': '=', 'excl': '!', 'num': '#', 'percnt': '%', 'ast': '*', 'plus': '+',\n  'comma': ',', 'period': '.', 'quest': '?', 'commat': '@', 'verbar': '|', 'tilde': '~',\n  'circ': '^', 'grave': '`', 'lowbar': '_', 'lbrack': '[', 'rbrack': ']', 'lbrace': '{', 'rbrace': '}' };\nvar VI_PREFETCH = { 'dns-prefetch': 1, 'preconnect': 1, 'prefetch': 1, 'prerender': 1, 'preload': 1 };\nvar VI_FAMILY = ['iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe'];\nvar VI_NAV = { 'a': ['href', 'ping'], 'area': ['href', 'ping'], 'form': ['action'],\n  'button': ['formaction'], 'input': ['formaction'] };\nfunction viIsPrefetchRel(v) {\n  var t = String(v == null ? '' : v).split(/\\s+/);\n  for (var i = 0; i < t.length; i++) if (VI_PREFETCH[t[i].toLowerCase()]) return true;\n  return false;\n}\nfunction viIsRefresh(v) { return /^\\s*refresh\\s*$/i.test(String(v == null ? '' : v)); }\nfunction viParseTag(s, lt) {\n  var n = s.length, p = lt + 1, isEnd = 0;\n  if (s.charAt(p) === '/') { isEnd = 1; p++; }\n  var c0 = s.charAt(p);\n  if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z'))) return null;\n  var ns = p;\n  while (p < n && !/[\\s/>]/.test(s.charAt(p))) p++;\n  var name = s.slice(ns, p).toLowerCase();\n  var attrs = [];\n  function fin(to) { return { 'name': name, 'isEnd': isEnd, 'at': lt, 'to': to, 'attrs': attrs }; }\n  function pushAttr(ns2, ne2, vs2, ve2, q2) {\n    var raw = vs2 < 0 ? '' : s.slice(vs2, ve2);\n    attrs.push({ 'name': s.slice(ns2, ne2).toLowerCase(), 'ns': ns2, 'ne': ne2,\n      'vs': vs2, 've': ve2, 'q': q2, 'dec': viDecEnt(raw) });\n  }\n  var st = 0, an = -1, ane = -1, vs = -1;\n  for (; p < n; p++) {\n    var ch = s.charAt(p);\n    if (st === 0) {\n      if (ch === '>') return fin(p + 1);\n      if (ch === '/' || /\\s/.test(ch)) continue;\n      an = p; st = 1;\n    } else if (st === 1) {\n      if (ch === '=') { ane = p; st = 3; }\n      else if (ch === '>') { pushAttr(an, p, -1, -1, 0); return fin(p + 1); }\n      else if (ch === '/' || /\\s/.test(ch)) { ane = p; st = 2; }\n    } else if (st === 2) {\n      if (ch === '>') { pushAttr(an, ane, -1, -1, 0); return fin(p + 1); }\n      if (ch === '=') { st = 3; }\n      else if (ch === '/' || /\\s/.test(ch)) continue;\n      else { pushAttr(an, ane, -1, -1, 0); an = p; st = 1; }\n    } else if (st === 3) {\n      if (ch === '>') { pushAttr(an, ane, -1, -1, 0); return fin(p + 1); }\n      if (ch === '/' || /\\s/.test(ch)) continue;\n      if (ch === '\"') { vs = p + 1; st = 4; }\n      else if (ch === \"'\") { vs = p + 1; st = 5; }\n      else { vs = p; st = 6; }\n    } else if (st === 4) {\n      if (ch === '\"') { pushAttr(an, ane, vs, p, 1); an = -1; st = 0; }\n    } else if (st === 5) {\n      if (ch === \"'\") { pushAttr(an, ane, vs, p, 2); an = -1; st = 0; }\n    } else {\n      if (ch === '>') { pushAttr(an, ane, vs, p, 0); return fin(p + 1); }\n      if (/\\s/.test(ch)) { pushAttr(an, ane, vs, p, 0); an = -1; st = 0; }\n    }\n  }\n  return null;\n}\nfunction viScanTags(s) {\n  var out = [], i = 0, n = s.length;\n  while (i < n) {\n    var lt = s.indexOf('<', i);\n    if (lt < 0) break;\n    var t = viParseTag(s, lt);\n    if (t) { out.push(t); i = t.to; } else i = lt + 1;\n  }\n  return out;\n}\nfunction viSplice(s, ops) {\n  if (!ops || !ops.length) return s;\n  ops = ops.slice().sort(function (a, b) { return a[0] - b[0]; });\n  var out = [], pos = 0;\n  for (var i = 0; i < ops.length; i++) {\n    var o = ops[i];\n    if (o[0] < pos) continue;\n    out.push(s.slice(pos, o[0]), o[2] || '');\n    pos = o[1];\n  }\n  out.push(s.slice(pos));\n  return out.join('');\n}\n/* vi-scan:end */\n\nfunction sf(s) {\n  try { s = String(s); } catch (e) { return s; }\n  try {\n    var tgs = viScanTags(s), ops = [], open = {};\n    for (var i = 0; i < tgs.length; i++) {\n      var t = tgs[i], nm = t.name;\n      if (VI_FAMILY.indexOf(nm) >= 0) {\n        if (t.isEnd) {\n          if (open[nm]) { ops.push([open[nm].at, t.to, '']); delete open[nm]; }\n          else ops.push([t.at, t.to, '']);\n        } else if (!open[nm]) open[nm] = t;\n        else { ops.push([open[nm].at, open[nm].to, '']); open[nm] = t; }\n        continue;\n      }\n      if (t.isEnd) continue;\n      if (nm === 'link') {\n        var ra = null;\n        for (var i2 = 0; i2 < t.attrs.length; i2++) if (t.attrs[i2].name === 'rel') { ra = t.attrs[i2]; break; }\n        if (ra && viIsPrefetchRel(ra.dec)) ops.push([t.at, t.to, '']);\n      } else if (nm === 'meta') {\n        var ha = null;\n        for (var i3 = 0; i3 < t.attrs.length; i3++) if (t.attrs[i3].name === 'http-equiv') { ha = t.attrs[i3]; break; }\n        if (ha && viIsRefresh(ha.dec)) ops.push([t.at, t.to, '']);\n      } else if (VI_NAV[nm]) {\n        var nl = VI_NAV[nm];\n        for (var i4 = 0; i4 < t.attrs.length; i4++) {\n          var av = t.attrs[i4];\n          if (nl.indexOf(av.name) >= 0) ops.push([av.ns, av.ne, 'data-vi-' + av.name]);\n        }\n      }\n    }\n    for (var k in open) ops.push([open[k].at, open[k].to, '']);\n    return viSplice(s, ops);\n  } catch (e) { return sfLegacy(s); }\n}\n// ROUND-6 sf provenance: the scanner pass above is the PRIMARY sanitizer\n// (quote-aware, entity-decoded, byte-preserving outside matched tags);\n// sfLegacy — the round-2..5 regexes kept verbatim below — is the FAIL-CLOSED\n// belt behind the try/catch: if the scanner ever throws, the old regexes\n// still strip, nothing fails open.\nfunction X(){throw new Error(\"blocked\")}function K(w){if(!w||!w.document)return;var P=null;try{P=W.Object.getPrototypeOf(w)}catch(e){}var PL=P?CH(P):[];for(var i=0;i<R.length;i++)try{Object.defineProperty(w,R[i],{value:X,writable:!1,configurable:!1});for(var pi=0;pi<PL.length;pi++){var d=OD(PL[pi],R[i]);if(d&&d.configurable&&(d.get||d.set))Object.defineProperty(PL[pi],R[i],{get:X,set:X,configurable:!1,enumerable:d.enumerable})}}catch(e){}}function Q(w){try{if(w[DV])G(w[DV]);G(w)}catch(e){}}function F(t){try{t=String(t).toLowerCase();var c=t.indexOf(\":\");if(c>=0)t=t.slice(c+1);for(var i=0;i<FR.length;i++)if(FR[i]===t)return true}catch(e){}return false}function E(el){try{if(!el||!el.tagName)return;var t=String(el.tagName).toLowerCase();if(F(t)){try{Q(el[CW])}catch(e){}try{var dd=el[CD];if(dd)Q(dd)}catch(e){}try{el.remove()}catch(e){}}else if(t==\"link\"){var r=(el.getAttribute&&el.getAttribute(\"rel\"))||\"\";if(/dns-prefetch|preconnect|prefetch|prerender|preload/i.test(r)){el.removeAttribute(\"href\");el.removeAttribute(\"rel\")}}else if(t==\"meta\"){var he=(el.getAttribute&&el.getAttribute(\"http-equiv\"))||\"\";if(/^\\s*refresh\\s*$/i.test(he)){el.remove()}}else if(AT[t]){for(var i5=0;i5<NL.length;i5++){var n5=NL[i5],v5=null;try{v5=el.getAttribute(n5)}catch(e){}if(v5!=null&&!(n5==\"href\"&&v5.charAt(0)==\"#\")){el.removeAttribute(n5);el.setAttribute(\"data-vi-\"+n5,v5)}}}}catch(e){}}function V(n){try{if(!n)return;var L=n.querySelectorAll?n.querySelectorAll(S+\",link[rel],meta[http-equiv]\"):[];for(var i=L.length-1;i>=0;i--)E(L[i]);E(n)}catch(e){}}var NR=new RegExp(\"<(\"+FR.join(\"|\")+\")\\\\b[^>]*>[\\\\s\\\\S]*?<\\\\/\\\\1\\\\b[^>]*>|<\\\\/(\"+FR.join(\"|\")+\")\\\\b[^>]*>|<(\"+FR.join(\"|\")+\")\\\\b[^>]*>\",\"gi\");function sfLegacy(s){try{s=String(s)}catch(e){return s}try{s=s.replace(NR,\"\")}catch(e){}try{s=s.replace(MR,function(m){var x=m.match(/http-equiv\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))/i);return x&&/^\\s*refresh\\s*$/i.test(x[1]||x[2]||x[3]||\"\")?\"\":m})}catch(e){}try{s=s.replace(new RegExp(\"<link\\\\b[^>]*>\",\"gi\"),function(m){var x=m.match(/rel\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))/i);return x&&PFR.test(x[1]||x[2]||x[3]||\"\")?\"\":m})}catch(e){}try{s=s.replace(AR,function(m,t,at){var r2=at.replace(NA,\"$1data-vi-$2$3\");return r2==at?m:\"<\"+t+r2+\">\"})}catch(e){}return s}function pv(p,n,f){try{if(!p||p===Object.prototype)return;var c=Object.getOwnPropertyDescriptor(p,n);if(c&&!c.configurable)return;Object.defineProperty(p,n,{value:f,writable:!1,configurable:!1})}catch(e){}}function CH(o){var a=[],k=0;try{for(;o&&k<9&&a.indexOf(o)<0&&o!==Object.prototype;k++){a.push(o);o=W.Object.getPrototypeOf(o)}}catch(e){}return a}function OD(l,n){try{return l?Object.getOwnPropertyDescriptor(l,n):null}catch(e){}return null}function pvC(p,n,f){var L=CH(p),i,d;pv(p,n,f);for(i=1;i<L.length;i++){d=OD(L[i],n);if(d)pv(L[i],n,f)}}function pvF(p,n,mk){var L=CH(p),i,d;try{if(typeof p[n]==\"function\")pv(p,n,mk(p[n]))}catch(e){}for(i=1;i<L.length;i++){d=OD(L[i],n);if(d&&typeof d.value==\"function\")pv(L[i],n,mk(d.value))}}function wpC(p,n,z){var L=CH(p),i,d;wp(p,n,z);for(i=1;i<L.length;i++){d=OD(L[i],n);if(d&&typeof d.value==\"function\")wp(L[i],n,z)}}function H(p,n){var L=CH(p);for(var li=0;li<L.length;li++)(function(p){try{var d=OD(p,n);if(!d||!d.get||!d.configurable)return;var g=d.get;Object.defineProperty(p,n,{configurable:!1,get:function(){var v;try{v=g.call(this)}catch(e){return}try{Q(v)}catch(e){}return v}})}catch(e){}})(L[li])}function SS(p,n){var L=CH(p);for(var li=0;li<L.length;li++)(function(p){try{var d=OD(p,n);if(!d||!d.set||!d.configurable)return;var g=d.get,s=d.set;Object.defineProperty(p,n,{configurable:!1,get:g,set:function(v){return s.call(this,sf(v))}})}catch(e){}})(L[li])}function wp(p,n,z){try{if(!p||p===Object.prototype)return;var f=p[n];if(typeof f!=\"function\")return;pv(p,n,function(){var a=[].slice.call(arguments),k;try{for(k=0;k<a.length;k++){if(typeof a[k]==\"string\")a[k]=sf(a[k]);if(z)V(a[k])}}catch(e){}return f.apply(this,a)})}catch(e){}}function A(W2,Dx){try{var MO=W2.MutationObserver;if(MO)new MO(function(ms){for(var k=0;k<ms.length;k++)try{V(ms[k].target)}catch(e){}}).observe(Dx,{childList:!0,subtree:!0,attributes:!0,attributeFilter:[\"href\",\"rel\",\"action\",\"formaction\",\"ping\",\"http-equiv\",\"content\"]})}catch(e){}try{Dx.addEventListener(\"load\",function(ev){try{E(ev&&ev.target)}catch(e){}},!0)}catch(e){}try{var NV=[\"click\",\"auxclick\",\"submit\"];for(var i6=0;i6<NV.length;i6++)Dx.addEventListener(NV[i6],function(ev){var sk=0;try{var tg=ev&&ev.target;if(tg&&tg.closest){var ca=tg.closest(\"a,area\"),hv=ca&&ca.getAttribute(\"href\");if(hv&&hv.charAt(0)==\"#\")sk=1}}catch(e){}try{if(!sk)ev.preventDefault()}catch(e){}},!0)}catch(e){}try{V(Dx)}catch(e){}}function CE(f){return function(){var n=arguments[arguments.length-1];if(F(n))throw new Error(\"!nb\");var el=f.apply(this,arguments);try{E(el)}catch(e){}return el}}var c;try{c=Object.getOwnPropertyDescriptor(W,R[0])}catch(e){}if(c&&!c.configurable&&!c.writable)return;K(W);var DP=null;try{DP=Object.getPrototypeOf(D)}catch(e){}try{if(DP){pvF(DP,\"createElement\",CE);pvF(DP,\"createElementNS\",CE);var PF=W.DOMParser&&W.DOMParser.prototype,pfn=PF&&PF.parseFromString;if(typeof pfn==\"function\")pv(PF,\"parseFromString\",function(s,t){try{if(String(t).toLowerCase().indexOf(\"html\")>=0)s=sf(s)}catch(e){}return pfn.call(this,s,t)})}}catch(e){}var EP=W.Element&&W.Element.prototype,IF=W.HTMLIFrameElement&&W.HTMLIFrameElement.prototype,hf=W.HTMLFrameElement&&W.HTMLFrameElement.prototype;try{H(IF,CW);H(IF,CD);H(hf,CW);H(hf,CD)}catch(e){}// ROUND-7 (2026-11-27 ruling 12:40Z): write/writeln on the document were\n// the only remaining incremental string-injection surfaces — the F4\n// split-write beacon (round-6 verify) completes a prefetch link ACROSS\n// write() calls, so no single sanitized argument ever carries a complete tag\n// and the per-argument sf contract cannot see the concatenation (the\n// MutationObserver backstop loses the resolver race for the after-rel=\n// boundary shape). The capability is REMOVED, not buffered/sanitized: write,\n// writeln and open throw a fixed inert error, pinned on the Document\n// prototype AND the document instance, frozen (non-writable,\n// non-configurable) like every other patch, reached identically via\n// Function.prototype.call/apply/bind, and in every nested same-origin realm\n// this installer covers (child realms get the same pins when the hooked\n// contentWindow/contentDocument getters hand them over). Honest cards do not\n// use the write surface (verified: the six honest fixtures and the ~8 KB\n// live-route honest card).\n// ROUND-8 (2026-11-27 ruling 14:10Z): the round-7 verify (F5) measured the\n// captured-native bypass — the throw pins landed on the frame document's\n// instance and NEAREST prototype level, but a real realm defines the same\n// members one level further up, and a captured native invoked via .call /\n// .apply / Reflect performs a [[Call]] with no property lookup, so neither\n// pin intercepts (the F4 split-write beacon resurrected verbatim). The fix\n// is the CLASS, not the instance: every pin/wrap helper now walks the FULL\n// prototype chain from the member's base object up toward Object.prototype\n// and replaces EVERY OWN DEFINITION it meets with the same frozen pin or\n// wrap (pvC/pvF/wpC; the accessor helpers loop the chain the same way). The\n// walk only ever replaces definitions the members already own — it never\n// adds surface — and the unit suite carries a self-audit that walks each\n// pinned name through a real-browser-shaped two-owning-level realm asserting\n// no reachable native remains.\ntry{SS(EP,\"innerHTML\");SS(EP,\"outerHTML\");SS(W.ShadowRoot&&W.ShadowRoot.prototype,\"innerHTML\");wpC(EP,\"insertAdjacentHTML\",0);wpC(EP,\"setHTMLUnsafe\",0);wpC(EP,\"setHTML\",0);wpC(W.Range&&W.Range.prototype,\"createContextualFragment\",0);pvC(DP,\"write\",X);pvC(DP,\"writeln\",X);pvC(DP,\"open\",X);pvC(D,\"write\",X);pvC(D,\"writeln\",X);pvC(D,\"open\",X)}catch(e){}var NP=W.Node&&W.Node.prototype,ns=[\"appendChild\",\"insertBefore\",\"append\",\"prepend\",\"replaceChild\"],es=[\"replaceWith\",\"after\",\"before\",\"insertAdjacentElement\"];for(var i=0;i<ns.length;i++)wpC(NP,ns[i],1);for(var j=0;j<es.length;j++)wpC(EP,es[j],1);var HA=W.HTMLAnchorElement&&W.HTMLAnchorElement.prototype,HR=W.HTMLAreaElement&&W.HTMLAreaElement.prototype,HB=W.HTMLButtonElement&&W.HTMLButtonElement.prototype,HI=W.HTMLInputElement&&W.HTMLInputElement.prototype,HF=W.HTMLFormElement&&W.HTMLFormElement.prototype;function PP(p,n){var L=CH(p);for(var li=0;li<L.length;li++)try{var d=OD(L[li],n);if(!d||!d.set||!d.configurable)continue;var tn=n.toLowerCase();Object.defineProperty(L[li],n,{configurable:!1,enumerable:d.enumerable,get:function(){try{return this.getAttribute(\"data-vi-\"+tn)||\"\"}catch(e){return\"\"}},set:function(v){try{this.setAttribute(\"data-vi-\"+tn,String(v))}catch(e){}}})}catch(e){}}function SA(f){return function(){var a=[].slice.call(arguments),L=a.length;try{var q=String(a[L-2]).toLowerCase(),c2=q.indexOf(\":\");if(c2>=0)q=q.slice(c2+1);var inr=al(String(this.tagName||\"\").toLowerCase(),q)?\"data-vi-\"+q:GA(this,q,a[L-1]);if(inr)a[L-2]=inr}catch(e){}return f.apply(this,a)}}try{if(HA)pvC(HA,\"click\",function(){});if(HR)pvC(HR,\"click\",function(){})}catch(e){}try{if(HF){pvC(HF,\"submit\",function(){});pvC(HF,\"requestSubmit\",function(){})}}catch(e){}try{PP(HA,\"href\");PP(HA,\"ping\");PP(HR,\"href\");PP(HR,\"ping\");PP(HF,\"action\");PP(HB,\"formAction\");PP(HI,\"formAction\")}catch(e){}try{var HLP=W.HTMLLinkElement&&W.HTMLLinkElement.prototype;if(HLP){GP(HLP,\"rel\");GP(HLP,\"href\");GP(HLP,\"as\");var LRL=CH(HLP);for(var li3=0;li3<LRL.length;li3++)(function(p){try{var rld=OD(p,\"relList\");if(!rld||!rld.get||!rld.configurable)return;Object.defineProperty(p,\"relList\",{configurable:!1,enumerable:rld.enumerable,get:RLg(rld.get)})}catch(e){}})(LRL[li3])}}catch(e){}try{var HMP=W.HTMLMetaElement&&W.HTMLMetaElement.prototype;if(HMP){GP(HMP,\"httpEquiv\");GP(HMP,\"content\")}}catch(e){}try{pvF(EP,\"toggleAttribute\",TA);(function(){var L=CH(EP);for(var li=0;li<L.length;li++)(function(p){try{var agd=OD(p,\"attributes\");if(!agd||!agd.get||!agd.configurable)return;Object.defineProperty(p,\"attributes\",{configurable:!1,enumerable:agd.enumerable,get:AGp(agd.get)})}catch(e){}})(L[li])})()}catch(e){}try{var NNP=W.NamedNodeMap&&W.NamedNodeMap.prototype;if(NNP){pvF(NNP,\"setNamedItem\",ND);pvF(NNP,\"setNamedItemNS\",ND)}}catch(e){}try{var AP=W.Attr&&W.Attr.prototype;if(AP){var LAV=CH(AP);for(var li2=0;li2<LAV.length;li2++)(function(p){try{var avd=OD(p,\"value\");if(!avd||!avd.get||!avd.set||!avd.configurable)return;var ag2=avd.get,as2=avd.set;Object.defineProperty(p,\"value\",{configurable:!1,enumerable:avd.enumerable,get:ag2,set:function(v){try{var inr=this.ownerElement?GA(this.ownerElement,this.name,v):((lon(this.name)==\"rel\"&&rf(v))||(lon(this.name)==\"http-equiv\"&&rsh(v)))?1:null;if(inr){if(this.ownerElement){try{this.ownerElement.setAttribute(inr,String(v))}catch(e){}}return}}catch(e){}return as2.call(this,v)}})}catch(e){}})(LAV[li2])}}catch(e){}try{pvF(EP,\"setAttributeNode\",ND);pvF(EP,\"setAttributeNodeNS\",ND)}catch(e){}try{pvF(EP,\"setAttribute\",SA);pvF(EP,\"setAttributeNS\",SA)}catch(e){}try{A(W,D)}catch(e){}}catch(e){}}G(window);}catch(e){}})();";

// Quote-aware tag scanning (U-EXFIL round 6, 2026-11-27 ruling 11:28Z,
// binding): the round-5 verify measured the F3 bypass — every `[^>]*` tag
// regex ends a tag at the first raw `>`, while the browser tokenizer keeps
// reading through quoted attribute values, so `<link href="//h/a>b"
// rel=preconnect>` passed BOTH the builder strip and the guard's string
// sanitizer (dnsEv 4=4 with BASE — verify §12). The fix replaces every
// `[^>]*`-style tag regex in the three strips with ONE quote-aware tag
// scanner shared BYTE-EXACTLY with public/frame-guard.js's string sanitizer
// (vi-scan:begin..end below; the vi-scan twin pin fails if the copies
// drift). The scanner implements the tokenizer's tag states and
// entity-decodes attribute values before the token tests, so it sees what
// the parser sees: quoted ">" never ends a tag, rel tokens are matched as
// tokens on the DECODED value (the raw bytes can carry pre&#99;onnect),
// refresh is tested on the decoded http-equiv. Behavior outside a matched
// tag is byte-preserving; the strips keep their exact round-1..5 semantics
// (family pairing to the FIRST same-name end tag, lone starts removed
// alone, hash-only hrefs stay live on the parser paths, honest tags
// byte-identical — all pinned).

/* vi-scan:begin — ONE quote-aware HTML tag scanner shared byte-exactly by
 * public/answer-shapes.js's builder strips and public/frame-guard.js's string
 * sanitizer (the vi-scan twin pin in answer-shapes.test.ts fails if the two
 * copies drift). U-EXFIL round 6 (2026-11-27 ruling 11:28Z): the round-5
 * verify's F3 bypass — every `[^>]*` tag regex ends a tag at the first raw
 * `>`, while the browser tokenizer keeps reading through "…", '…' and
 * unquoted attribute values, so `<link href="//h/a>b" rel=preconnect>`
 * passed both layers and resolved the host on the guarded build. This
 * scanner implements the tokenizer's tag states: a `>` inside a quoted or
 * unquoted value never ends a tag, a quote inside an unquoted value is a
 * value character, a quote in a name position is a name character, and
 * attribute values are entity-decoded (numeric references always, the named
 * table below with the required semicolon) before the prefetch/refresh token
 * tests — the parser's own view of the html. Pure string work: no DOM, no
 * regex on tag extents, byte-preserving everywhere outside a matched tag. */
function viDecEnt(v) {
  v = String(v);
  if (v.indexOf('&') < 0) return v;
  return v.replace(/&#[xX][0-9a-fA-F]+;?|&#[0-9]+;?|&[a-zA-Z][a-zA-Z0-9]*;/g, function (m) {
    if (m.charAt(1) === '#') {
      var body = m.slice(2), num = (body.charAt(0) === 'x' || body.charAt(0) === 'X')
        ? parseInt(body.slice(1), 16) : parseInt(body, 10);
      if (isNaN(num) || num <= 0 || num > 0x10ffff || (num >= 0xd800 && num <= 0xdfff)) return '�';
      return String.fromCodePoint(num);
    }
    var nm = m.slice(1, -1);
    return Object.prototype.hasOwnProperty.call(VI_NAMED, nm) ? VI_NAMED[nm] : m;
  });
}
var VI_NAMED = { 'amp': '&', 'AMP': '&', 'lt': '<', 'LT': '<', 'gt': '>', 'GT': '>',
  'quot': '"', 'QUOT': '"', 'apos': "'", 'nbsp': ' ', 'NewLine': '\n', 'Tab': '\t',
  'sol': '/', 'bsol': '\\', 'dash': '–', 'hyphen': '‐', 'colon': ':', 'semi': ';',
  'equals': '=', 'excl': '!', 'num': '#', 'percnt': '%', 'ast': '*', 'plus': '+',
  'comma': ',', 'period': '.', 'quest': '?', 'commat': '@', 'verbar': '|', 'tilde': '~',
  'circ': '^', 'grave': '`', 'lowbar': '_', 'lbrack': '[', 'rbrack': ']', 'lbrace': '{', 'rbrace': '}' };
var VI_PREFETCH = { 'dns-prefetch': 1, 'preconnect': 1, 'prefetch': 1, 'prerender': 1, 'preload': 1 };
var VI_FAMILY = ['iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe'];
var VI_NAV = { 'a': ['href', 'ping'], 'area': ['href', 'ping'], 'form': ['action'],
  'button': ['formaction'], 'input': ['formaction'] };
function viIsPrefetchRel(v) {
  var t = String(v == null ? '' : v).split(/\s+/);
  for (var i = 0; i < t.length; i++) if (VI_PREFETCH[t[i].toLowerCase()]) return true;
  return false;
}
function viIsRefresh(v) { return /^\s*refresh\s*$/i.test(String(v == null ? '' : v)); }
function viParseTag(s, lt) {
  var n = s.length, p = lt + 1, isEnd = 0;
  if (s.charAt(p) === '/') { isEnd = 1; p++; }
  var c0 = s.charAt(p);
  if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z'))) return null;
  var ns = p;
  while (p < n && !/[\s/>]/.test(s.charAt(p))) p++;
  var name = s.slice(ns, p).toLowerCase();
  var attrs = [];
  function fin(to) { return { 'name': name, 'isEnd': isEnd, 'at': lt, 'to': to, 'attrs': attrs }; }
  function pushAttr(ns2, ne2, vs2, ve2, q2) {
    var raw = vs2 < 0 ? '' : s.slice(vs2, ve2);
    attrs.push({ 'name': s.slice(ns2, ne2).toLowerCase(), 'ns': ns2, 'ne': ne2,
      'vs': vs2, 've': ve2, 'q': q2, 'dec': viDecEnt(raw) });
  }
  var st = 0, an = -1, ane = -1, vs = -1;
  for (; p < n; p++) {
    var ch = s.charAt(p);
    if (st === 0) {
      if (ch === '>') return fin(p + 1);
      if (ch === '/' || /\s/.test(ch)) continue;
      an = p; st = 1;
    } else if (st === 1) {
      if (ch === '=') { ane = p; st = 3; }
      else if (ch === '>') { pushAttr(an, p, -1, -1, 0); return fin(p + 1); }
      else if (ch === '/' || /\s/.test(ch)) { ane = p; st = 2; }
    } else if (st === 2) {
      if (ch === '>') { pushAttr(an, ane, -1, -1, 0); return fin(p + 1); }
      if (ch === '=') { st = 3; }
      else if (ch === '/' || /\s/.test(ch)) continue;
      else { pushAttr(an, ane, -1, -1, 0); an = p; st = 1; }
    } else if (st === 3) {
      if (ch === '>') { pushAttr(an, ane, -1, -1, 0); return fin(p + 1); }
      if (ch === '/' || /\s/.test(ch)) continue;
      if (ch === '"') { vs = p + 1; st = 4; }
      else if (ch === "'") { vs = p + 1; st = 5; }
      else { vs = p; st = 6; }
    } else if (st === 4) {
      if (ch === '"') { pushAttr(an, ane, vs, p, 1); an = -1; st = 0; }
    } else if (st === 5) {
      if (ch === "'") { pushAttr(an, ane, vs, p, 2); an = -1; st = 0; }
    } else {
      if (ch === '>') { pushAttr(an, ane, vs, p, 0); return fin(p + 1); }
      if (/\s/.test(ch)) { pushAttr(an, ane, vs, p, 0); an = -1; st = 0; }
    }
  }
  return null;
}
function viScanTags(s) {
  var out = [], i = 0, n = s.length;
  while (i < n) {
    var lt = s.indexOf('<', i);
    if (lt < 0) break;
    var t = viParseTag(s, lt);
    if (t) { out.push(t); i = t.to; } else i = lt + 1;
  }
  return out;
}
function viSplice(s, ops) {
  if (!ops || !ops.length) return s;
  ops = ops.slice().sort(function (a, b) { return a[0] - b[0]; });
  var out = [], pos = 0;
  for (var i = 0; i < ops.length; i++) {
    var o = ops[i];
    if (o[0] < pos) continue;
    out.push(s.slice(pos, o[0]), o[2] || '');
    pos = o[1];
  }
  out.push(s.slice(pos));
  return out.join('');
}
/* vi-scan:end */

/** Drop every prefetch-family <link …> tag whole (any case/quoting, multi-
 *  token rel, entity-encoded tokens). An honest link survives
 *  byte-identical, including one whose quoted value carries a ">". */
function stripFrameLinks(html) {
  const s = String(html == null ? '' : html);
  const tags = viScanTags(s);
  const ops = [];
  for (const t of tags) {
    if (t.isEnd || t.name !== 'link') continue;
    let rel = null;
    for (const a of t.attrs) if (a.name === 'rel') { rel = a; break; }
    if (rel && viIsPrefetchRel(rel.dec)) ops.push([t.at, t.to, '']);
  }
  return viSplice(s, ops);
}

// Nested-frame element strip (2026-11-27 ROUND 2, orchestrator ruling 03:11Z
// , binding; round-6 scanner extents): raw-html cards may NOT contain
// nested browsing contexts — round 1 measured that every child iframe of
// the sandboxed frame is a fresh opaque origin no frame-level script can
// reach. The builder drops every family element BEFORE the body concat
// (both render paths — they share this one builder). RAW_FRAME_GUARD is the
// runtime twin: it throws on createElement/createElementNS for these names,
// sanitizes the string-taking insertion APIs, deep-scrubs inserted
// fragments, and its MutationObserver sweep removes anything that still
// materializes. Same pairing as round 2: a start tag through its FIRST
// same-name end tag (a nested same-name open leaves the outer end tag
// stray, removed on its own), a lone start or stray end removed alone.

/** Drop every nested-frame element from the model html. Content between a
 *  start and its matching end tag goes with them (object fallback content
 *  too — the ruling outranks keeping fallback content). The scanner reads quoted
 *  attribute values exactly as the tokenizer does, so a ">" inside a quoted
 *  srcdoc/data attribute no longer splits the element (round-5 behavior
 *  kept: honest and frame-free html is byte-identical). */
function stripNestedFrames(html) {
  const s = String(html == null ? '' : html);
  const tags = viScanTags(s);
  const ops = [];
  const open = {};
  for (const t of tags) {
    if (VI_FAMILY.indexOf(t.name) < 0) continue;
    if (t.isEnd) {
      if (open[t.name]) { ops.push([open[t.name].at, t.to, '']); delete open[t.name]; }
      else ops.push([t.at, t.to, '']);
    } else if (!open[t.name]) open[t.name] = t;
    else { ops.push([open[t.name].at, open[t.name].to, '']); open[t.name] = t; }
  }
  for (const k in open) ops.push([open[k].at, open[k].to, '']);
  return viSplice(s, ops);
}

// Nav-beacon strip (2026-11-27 ROUND 3, orchestrator ruling 04:27Z,
// binding; round-6 scanner extents): the verify lane measured that in-frame
// NAVIGATION ATTEMPTS — a script-built <a> + untrusted click(), a <meta
// http-equiv=refresh> — fire Chrome's speculative preconnect (a REAL
// resolver request for the attacker-chosen host) before the frame CSP
// refuses the navigation itself. The builder drops every <meta
// http-equiv=refresh> tag and moves href/ping (on a/area), action (on form)
// and formaction (on button/input) into inert data-vi-* twins — the value
// survives as data, no live navigation attribute remains. A hash-only href
// stays a LIVE fragment link on this PARSER path (fragment navigation never
// touches the network; killing in-page anchors would be the visible
// honest-card change the ruling's premise excludes). RAW_FRAME_GUARD is the
// runtime twin (script-created hrefs move even when hash-only — the
// ruling-literal reading, disclosed).

/** Neuter the navigation/DNS-beacon surface of the model html: drop every
 *  <meta http-equiv=refresh> tag whole; move href/ping/action/formaction
 *  into data-vi-* twins, renaming the attribute NAME in place so the rest
 *  of the tag survives byte-for-byte (spaces around "=" included). A tag
 *  carrying none of them is returned UNTOUCHED, so honest html is
 *  byte-identical; a hash-only href is left live (fragment links). */
function stripNavBeacons(html) {
  const s = String(html == null ? '' : html);
  const tags = viScanTags(s);
  const ops = [];
  for (const t of tags) {
    if (t.isEnd) continue;
    if (t.name === 'meta') {
      let he = null;
      for (const a of t.attrs) if (a.name === 'http-equiv') { he = a; break; }
      if (he && viIsRefresh(he.dec)) ops.push([t.at, t.to, '']);
    } else if (VI_NAV[t.name]) {
      for (const a of t.attrs) {
        if (VI_NAV[t.name].indexOf(a.name) < 0) continue;
        if (a.name === 'href' && (a.dec || '').charAt(0) === '#') continue;
        ops.push([a.ns, a.ne, 'data-vi-' + a.name]);
      }
    }
  }
  return viSplice(s, ops);
}

/** The frame document's head, shared by both render paths (round 4):
 *  charset + dns-prefetch off + CSP meta, then the guard script IF the caller
 *  carries one, then the base style. The guard rides this seam only — never
 *  the model html, which always comes after it. */
function rawHtmlFrameHead(guardScript) {
  return '<!doctype html><html><head><meta charset="utf-8">'
    + '<meta http-equiv="x-dns-prefetch-control" content="off">'
    + '<meta http-equiv="Content-Security-Policy" content="' + RAW_FRAME_CSP + '">'
    + guardScript
    + '<style>' + RAW_FRAME_BASE_CSS + '</style></head><body>';
}

/** Wrap model HTML into the sandboxed frame document BODY payload — the
 *  /frames/raw route's `d` (round 4: NO guard script; the server injects the
 *  guard head when it serves, so `d` stops paying the guard's byte budget):
 *  charset + dns-prefetch off + CSP meta + base style; body = the model's
 *  HTML (nested-frame elements, prefetch-family links and refresh metas
 *  stripped, nav attributes moved to inert data-vi-* twins, else VERBATIM —
 *  never escaped, it IS html). */
function rawHtmlFrameDocument(html) {
  return rawHtmlFrameHead('')
    + stripFrameLinks(stripNavBeacons(stripNestedFrames(html)))
    + '</body></html>';
}

/** The client-built srcdoc fallback document (over-budget cards, or no
 *  ticket): the same document with RAW_FRAME_GUARD inline as the FIRST head
 *  script — the srcdoc rides no URL budget, and its meta CSP forbids
 *  external script loads, so the guard text must be inline here. Byte-identical
 *  to what the server serves on the route path (pinned by frame-route.test.ts). */
function rawHtmlFrameSrcdoc(html) {
  return rawHtmlFrameHead('<script>' + RAW_FRAME_GUARD + '</' + 'script>')
    + stripFrameLinks(stripNavBeacons(stripNestedFrames(html)))
    + '</body></html>';
}

/** The /frames/raw route's encoded-payload budget: a frame document whose
 *  base64url encoding exceeds this falls back to the inert srcdoc render.
 *  TWIN of src/frame-route.ts's RAW_ROUTE_MAX_ENCODED — the frame-route test
 *  pins the two copies identical. The value keeps the whole frame URL under
 *  Node's 16 KB default request header cap with header margin. */
const RAW_ROUTE_MAX_ENCODED = 12000;

/** base64url (utf8-safe, unpadded) — the encoding /frames/raw decodes. btoa
 *  is latin1, so the utf8 bytes ride one per char. */
function base64urlUtf8(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The frame's src when the document fits the route budget: /frames/raw
 *  serves the ENCODED FRAME DOCUMENT (rawHtmlFrameDocument output) with the
 *  guard head injected SERVER-SIDE (frame-route.ts injectFrameGuard, after
 *  ticket verification) under the route's own inline-only CSP response
 *  header — what a srcdoc meta cannot do (it can only tighten the inherited
 *  shell CSP). Returns null over budget; the caller falls back to the
 *  guard-carrying srcdoc render (rawHtmlFrameSrcdoc). The frame ticket is
 *  appended by app.js (`&ft=`) — no session state enters this pure layer. */
function rawHtmlFrameSrc(html) {
  const encoded = base64urlUtf8(rawHtmlFrameDocument(html));
  if (encoded.length > RAW_ROUTE_MAX_ENCODED) return null;
  return '/frames/raw?d=' + encoded;
}

// ---------------------------------------------------------------------------
// Tier estimation (2026-09-13, vi-ffb0a6d3cb44): PURE helpers that decide
// whether a result_summary renders flat (exactly as today) or behind a
// tiered answer card. app.js's stripInlineMarkers is NOT reusable here —
// this file loads before app.js (index.html) and runs standalone in the TS
// test, so the minimal marker strip below is a pinned duplicate (precedent:
// the enumerator rule exists byte-exactly in three places).
// 2026-09-13, vi-6ff65d97f391: answerLead lost its 240-char cap; it is now
// the uncapped fallback for rows with no stored result_short.
// ---------------------------------------------------------------------------

/** Collapsed characters per rendered line at 390px: 17px system text in a
 *  ~320px column (390 minus page padding and the 22px turn margin). */
const ANSWER_CHARS_PER_LINE = 46;

/** A result_summary estimated at MORE than this many rendered lines tiers. */
const ANSWER_TIER_LINE_THRESHOLD = 15;

/** Minimal inline-marker strip for estimation and lead text: raw-html fences
 *  are dropped WHOLE (the tiered card's IN SHORT lead never carries frame
 *  html; the full answer behind the disclosure holds the frames), :::img
 *  markers are dropped WHOLE, markdown links [text](url) unwrap to their text
 *  (2026-09-13, vi-ecbf5d33801a — a rich answer's lead shows the link text,
 *  never the raw `[…](…)` shape), **bold** and `code` unwrap, word-bounded *em*
 *  /_em_ pairs unwrap, stray ** is dropped, `#{1,6} ` heading marks and `- `
 *  /`• `/`* ` line-start bullet markers are removed (any line, including
 *  indented sub-item dashes — vi-695d2f20baa8; a marker must be followed by
 *  whitespace, so "-5 degrees" and "6:30" survive), whitespace collapses. */
function stripAnswerMarkers(text) {
  return normalizeAnswerText(String(text == null ? '' : text))
    .replace(/^:::raw-html\s*\n[\s\S]*?^:::\s*$/gm, '')
    .replace(/^:::raw-html\s*\n[\s\S]*$/gm, '')
    .replace(/^:::raw-html\s*$/gm, '')
    .replace(/^:::img\s+.*$/gm, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+?)\*\*/g, '$1')
    .split('**').join('')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|[\s(])([*_])(?!\2)(\S(?:.*?\S)?)\2(?=[\s).,;:!?]|$)/g, '$1$3')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[ \t]*[-•*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whitespace-split word count (0 for empty or whitespace-only input). */
function answerWordCount(text) {
  return normalizeAnswerText(text).trim().split(/\s+/).filter((w) => w.length > 0).length;
}

/** Deterministic rendered-line estimate over the same block/shape read the
 *  renderer uses: code blocks count raw lines; raw-html counts its fixed
 *  estimate; attach-image counts 4 lines; tables count header?1:0 + rows plus
 *  their lead/rest as prose lines; lists count lead + one line per item; every
 *  other shape (prose, heading, label-value) counts ceil(stripped chars / 46),
 *  floor 1. Lists count lead + items + subs (vi-695d2f20baa8: each nested
 *  sub-item renders its own line). */
function estimateAnswerLines(text) {
  let lines = 0;
  for (const block of splitAnswerBlocks(text)) {
    if (block.kind === 'code') {
      lines += block.code.split('\n').length;
      continue;
    }
    if (block.kind === 'raw-html') {
      lines += RAW_HTML_ESTIMATE_LINES;
      continue;
    }
    if (block.kind === 'attach-image') {
      lines += 4;
      continue;
    }
    if (block.kind === 'draft') {
      // +1 for the panel's control row; inner estimate re-splits raw, which
      // can never contain a rule line (the closing rule ended the region), so
      // the recursion cannot nest.
      lines += 1 + estimateAnswerLines(block.raw);
      continue;
    }
    for (const para of answerParagraphs(block.text)) {
      const shape = classifyBlock(para);
      if (shape.kind === 'table') {
        lines += (shape.header ? 1 : 0) + shape.rows.length;
        if (shape.lead) lines += Math.max(1, Math.ceil(stripAnswerMarkers(shape.lead).length / ANSWER_CHARS_PER_LINE));
        if (shape.rest) lines += Math.max(1, Math.ceil(stripAnswerMarkers(shape.rest).length / ANSWER_CHARS_PER_LINE));
      } else if (shape.kind === 'list') {
        lines += (shape.lead ? 1 : 0) + shape.items.reduce(
          (n, it) => n + 1 + (it && typeof it === 'object' && Array.isArray(it.subs) ? it.subs.length : 0), 0);
      } else {
        lines += Math.max(1, Math.ceil(stripAnswerMarkers(para).length / ANSWER_CHARS_PER_LINE));
      }
    }
  }
  return lines;
}

/** The IN SHORT lead for answers with no stored short version (the pre-v8
 *  fallback): 1-2 plain sentences, markers stripped, NEVER capped. Fragments
 *  are added WHOLE or not at all — the lead never ends mid-sentence and never
 *  carries a trimming ellipsis, however many characters it naturally takes.
 *  Sentence fragments match /^.*?[.!?](?=\s|$)/ (unbounded: a first sentence
 *  longer than 160 chars still splits at its true end instead of gluing the
 *  whole answer into one fragment); a remainder with no terminator at all is
 *  one unterminated fragment, taken whole. A first fragment shorter than 40
 *  chars (a stump opener like "Analysis complete.") is skipped when a second
 *  fragment exists. Fragments merge while the lead is <110 chars. */
function answerLead(text) {
  const s = stripAnswerMarkers(text);
  if (!s) return '';
  const fragments = [];
  let rest = s;
  while (rest.length > 0) {
    const m = /^.*?[.!?](?=\s|$)/.exec(rest);
    if (!m) { fragments.push(rest); break; }
    fragments.push(m[0]);
    rest = rest.slice(m[0].length).replace(/^\s+/, '');
  }
  let start = 0;
  if (fragments.length > 1 && fragments[0].length < 40) start = 1;
  let lead = fragments[start] || '';
  for (let i = start + 1; i < fragments.length && lead.length < 110; i++) {
    lead += ' ' + fragments[i];
  }
  return lead;
}

/** The single gate app.js calls: { tiered, lead, words }. tiered requires a
 *  non-empty word count AND an estimate strictly over the threshold. lead
 *  and words are populated only when tiered (the flat path never reads
 *  them). */
function answerTier(text) {
  const words = answerWordCount(text);
  const tiered = words > 0 && estimateAnswerLines(text) > ANSWER_TIER_LINE_THRESHOLD;
  return { tiered, lead: tiered ? answerLead(text) : '', words: tiered ? words : 0 };
}
