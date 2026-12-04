/**
 * Answer shape layer tests (2026-09-11, vi-35a4487d5c04): public/
 * answer-shapes.js is a DOM-free classic script evaluated with the DOM
 * globals shadowed to undefined; the corpus below is pinned verbatim from the
 * real ledger answers (Strava vi-f150dc700e5b, Swiggy prose vi-682a17c7e13)
 * plus the time/range anti-regression strings. The enumerator regex is pinned
 * as an exact string because scripts/migrate_answer_format.py mirrors it and
 * app.js carries the untouched original — three copies, one rule.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

// --- verbatim ledger corpus ------------------------------------------------

const STRAVA_LABEL = 'Strava Title:\nHills + Strides 7K';
const STRAVA_MAIN = 'Main\n- 25m 163-189w\n- 4x (20s 221-252w / 100s 142-163w)';
const STRAVA_WARMUP = 'Warmup\n- 10m 142-163w';

const SWIGGY_INTRO =
  'The underlying reason Swiggy blocks automated sessions is not the language model being used, ' +
  'but the networking and security perimeter of the website itself:';
const SWIGGY_NUMBERED_LIST =
  '1) The language model never sees your session cookies.\n' +
  '2) The website fingerprints the browser and blocks automated logins.';
const SWIGGY_SAME_PARA = SWIGGY_INTRO + '\n' + SWIGGY_NUMBERED_LIST;
const SINGLE_MID_PROSE = 'There are three reasons: 1) cookies, 2) fingerprints, 3) automation.';
const SINGLE_NUMBERED_ALONE = '1) Only one item here.';

const TIME_SAFE_A = 'about 13 km';
const TIME_SAFE_B = '6:30-7:30 PM';
const TIME_SAFE_FULL = 'The walk is about 13 km, meet 6:30-7:30 PM.';

const CODE_FENCE_FULL = 'Here is the script:\n```python\nprint(1)\n\nprint(2)\n```\nRun it twice.';
const TABLE_WITH_HEADER = '| Day | Km |\n|---|---|\n| Mon | 6.3 |';
const TABLE_HEADERLESS = '| A | B |\n| 1 | 2 |';

// vi-1523ed6349b3 (2026-10-18): the real card vi-c0f84c35b206, table
// paragraph verbatim from the ledger. Its LAST row was written without the
// trailing `|`, and the every-line-starts-AND-ends-with-`|` rule dropped the
// WHOLE block to prose — the operator saw raw markdown on the card. GFM rows
// may omit the trailing pipe; the classifier has to accept that.
const FAILING_TABLE_PARA = [
  '| Item | Who moves |',
  '|---|---|',
  '| **Send the four employer request emails** — Stark Systems payroll, Initech, Globex, Umbrella Labs (drafts shown on the earlier card) | **You: tap yes on the approval card** — it is still waiting |',
  '| Official ProvFund passbook PDF (their portal is faulting) | Me — retry is running right now |',
  '| Five sworn duties letters — you pick the signers (Stark Systems, Initech, Wayne Logistics, Globex, Acme Corp) | You pick, I finalize the drafts |',
  '| **Acme Corp letters originality** — the "suitably correcting" thread means I need your word on which are original (refusal risk if altered) | You decide |',
  '| example-project: confirm the exact evidence set per employer | You chase them (asked 13 Oct) |',
  '| Two project reports + knowledge essays (RPL pathway) | I draft, you review — not started',
].join('\n');

// The full failing card, verbatim (blank-line paragraphs; no trailing
// newline): every other block in it classified fine — only the table
// paragraph fell to prose.
const FAILING_TABLE_CARD = [
  '### Done so far — the sweep itself is finished',
  '',
  'Everything that can be collected without asking an employer is in hand:',
  '',
  '- **Mail, Drive, OneDrive and local-disk sweeps** (~17 Oct): about 60 documents indexed and saved — offer letters, relieving letters, payslips, Form 16s, ID and degree scans, reference contacts per employer.',
  '- **Personal vault** (17 Oct): opened with your approval, held only duplicates of files already collected, locked again.',
  '- **Education**: complete — both Synth Institute degrees plus the official transcript (graduation Aug 2012).',
  '- **ProvFund** (18 Oct): ProvFund ID proven, 11 member-year passbooks downloaded, Stark Systems PF transfer traced into your current account.',
  '- **Bank proof** (18 Oct): SynthBank statements for every employer\'s start and end months. First and last salary credits verified for all four employers — including Stark Systems\' first salary (Jun 2019) and Initech\'s last (Jul 2024). A missing Jun-2019 statement was fetched and unlocked specially for that.',
  '- **Truthfulness checks** (17 Oct): Umbrella Labs exits under the name Umbrella Group on the form; Stark Systems\'s last working day (Feb 2022) proven from the relieving letter; your Acme Corp start date sits safely after graduation.',
  '- **Tracker**: the one Sheet + Doc refreshed in place tonight, current with all of the above.',
  '',
  '### Pending now — one tap unblocks most of it',
  '',
  FAILING_TABLE_PARA,
].join('\n');

// Phrase-style numbered list, no trailing periods (vi-4b9ccc9da3c6): the
// enumerator rule alone only recognizes item 2+ when the prior item ends in
// [.!?:], so this fell through to prose before answerLineDigitSplit existed.
const SHORT_NUMBERED_LIST = '1. Buy milk\n2. Walk the dog\n3. Call mom';
const LED_NUMBERED_LIST = 'Next steps\n1. Buy milk\n2. Walk the dog';

// Bold-label lead line above a dash list, items ending in sentence
// punctuation (t-311/D2, filed 2026-09-14 while fixing vi-296bede58299): the
// label's closing `**` never matches the enumerator lookbehind, but each
// dash item ends in `.` — so the OLD enumerator-first order found marks
// starting at item 2 only, folding the label and item 1 into `lead` (with a
// literal `- ` left inside it) and reporting just 2 items instead of 3.
const BOLD_LABEL_DASH_LIST =
  '**What is repaired now.**\n- item one.\n- item two.\n- item three.';

// --- tier estimation fixtures (vi-ffb0a6d3cb44) ------------------------------

const QUEUE_ONE_LINER =
  'It pages at **5,000 pending messages**. During the incident the retry loop ' +
  'kept the queue between 3,000 and 4,500, so it never fired.';

const TIER_BOUNDARY_NOT_TIERED = 'Fix plan\n' + Array.from({ length: 14 }, (_, i) => `- Step ${i + 1}`).join('\n');
const TIER_ONE_OVER = 'Fix plan\n' + Array.from({ length: 15 }, (_, i) => `- Step ${i + 1}`).join('\n');

const CODE_ESTIMATE = 'Run this:\n\n```bash\ncurl -X POST https://example.com/book\n```\n\nDone.';

const LEAD_STUMP =
  'Analysis complete. I investigated the failing deploy pipeline for the ' +
  'payments service by first reproducing the failure locally with a pinned checkout.';
const LEAD_MERGE =
  'The deploy did not fail from bad code this time. A rotated webhook secret ' +
  'never reached the running service. Redeploy now.';
const LEAD_UNTERMINATED = 'word '.repeat(52).trim();
const LEAD_MARKERS = '**Bold start.** Then `code` and *emphasis* here.';

// --- loader -----------------------------------------------------------------

function loadShapes(): Record<string, any> {
  // ANSWER_SHAPES_JS override (inline-links APP_JS idiom): a mutation/red-first
  // proof loads a BASE copy of the file without touching the working tree.
  const src = readFileSync(process.env['ANSWER_SHAPES_JS'] || join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8');
  // Shadow the DOM globals to undefined: the layer must run with none of them.
  const factory = new Function(
    'document', 'window', 'localStorage',
    src + '\n; return { splitAnswerBlocks, classifyBlock, looksStructured, shapeFingerprint, stripAnswerMarkers, answerWordCount, estimateAnswerLines, answerLead, answerTier, rawHtmlFrameDocument, rawHtmlFrameSrc, RAW_FRAME_CSP, RAW_FRAME_BASE_CSS, RAW_HTML_ESTIMATE_LINES, RAW_ROUTE_MAX_ENCODED,'
      + ' RAW_FRAME_GUARD: (typeof RAW_FRAME_GUARD === "undefined" ? undefined : RAW_FRAME_GUARD),'
      + ' rawHtmlFrameSrcdoc: (typeof rawHtmlFrameSrcdoc === "undefined" ? undefined : rawHtmlFrameSrcdoc),'
      + ' stripFrameLinks: (typeof stripFrameLinks === "undefined" ? undefined : stripFrameLinks),'
      + ' stripNestedFrames: (typeof stripNestedFrames === "undefined" ? undefined : stripNestedFrames),'
      + ' stripNavBeacons: (typeof stripNavBeacons === "undefined" ? undefined : stripNavBeacons) };'
  );
  return factory(undefined, undefined, undefined);
}

const shapes = loadShapes();

// --- DOM-free + twin pins ---------------------------------------------------

describe('answer-shapes: purity and pinned regex', () => {
  it('contains no DOM, window or storage references', () => {
    const src = readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8');
    for (const banned of ['document.', 'window.', 'localStorage']) {
      assert.ok(!src.includes(banned), `answer-shapes.js must not contain "${banned}"`);
    }
  });

  it('carries the app.js findEnumerators regex byte-exactly', () => {
    const src = readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8');
    assert.ok(
      src.includes('(?:^|(?<=[.!?:]\\s))(?:(\\d{1,3})[.)]|[-•*])\\s+'),
      'the enumerator regex copy drifted from app.js findEnumerators'
    );
  });

  it('exposes exactly the four consumed globals as functions', () => {
    for (const name of ['splitAnswerBlocks', 'classifyBlock', 'looksStructured', 'shapeFingerprint']) {
      assert.equal(typeof shapes[name], 'function', `${name} must be a function`);
    }
  });
});

// --- splitAnswerBlocks -------------------------------------------------------

describe('splitAnswerBlocks', () => {
  it('empty input yields no blocks', () => {
    assert.deepEqual(shapes.splitAnswerBlocks(''), []);
  });

  it('extracts a fenced run with language, spanning a blank line, prose around it', () => {
    assert.deepEqual(shapes.splitAnswerBlocks(CODE_FENCE_FULL), [
      { kind: 'text', text: 'Here is the script:' },
      { kind: 'code', lang: 'python', code: 'print(1)\n\nprint(2)' },
      { kind: 'text', text: 'Run it twice.' },
    ]);
  });

  it('an unterminated fence takes the rest of the text as code', () => {
    assert.deepEqual(shapes.splitAnswerBlocks('before\n```\ncode line'), [
      { kind: 'text', text: 'before' },
      { kind: 'code', lang: '', code: 'code line' },
    ]);
  });

  it('a mid-line triple backtick is inline text, not a fence', () => {
    assert.deepEqual(shapes.splitAnswerBlocks('use ```x``` inline'), [
      { kind: 'text', text: 'use ```x``` inline' },
    ]);
  });

  it('CRLF normalizes to LF before any line logic', () => {
    assert.deepEqual(shapes.splitAnswerBlocks('a\r\n\r\nb'), [
      { kind: 'text', text: 'a' },
      { kind: 'text', text: 'b' },
    ]);
    const blocks = shapes.splitAnswerBlocks(STRAVA_WARMUP.replace('\n', '\r\n'));
    assert.equal(blocks.length, 1);
    assert.equal(shapes.classifyBlock(blocks[0].text).kind, 'list');
  });

  it('a table stays one text block for classifyBlock', () => {
    const blocks = shapes.splitAnswerBlocks(TABLE_WITH_HEADER);
    assert.deepEqual(blocks, [{ kind: 'text', text: TABLE_WITH_HEADER }]);
  });
});

// --- rich answer end-to-end (vi-4399b3419c50 regression, 2026-09-23) ---------
//
// The incident: an answer card landed as ONE unbroken prose paragraph. The
// renderer was never at fault — it cannot invent structure the stored summary
// lacks — so this corpus pins BOTH halves of the guarantee: every shape the
// answer register teaches (### heading, **bold**, - list, pipe table, code
// fence, link) classifies into its rich block, and the pure text pipeline
// never entity-escapes anything (the DOM layer is no-innerHTML, so a
// double-escape could only enter through a text transform that does not
// exist). The write-side twin — the flat-prose refusal in task_complete.py —
// keeps an unstructured wall from landing in the first place.

const RICH_ANSWER_SAMPLE = [
  '### Found the real bug',
  '',
  "The earlier check only looked for empty values, not filler text. A 5 < 7 & 'quote' sample.",
  '',
  '**What was cleared**',
  '',
  '- Cleared both conversations right now',
  '- **Fixed the underlying code** so filler can never stick again',
  '',
  '### Where it stands',
  '',
  '| Conversation | State |',
  '|---|---|',
  '| First thread | Clean |',
  '| Second thread | Clean |',
  '',
  '```bash',
  'pa health   # 5 < 7 & more',
  '```',
  '',
  'Full write-up at https://example.com/postmortem, done.',
].join('\n');

describe('rich answer sample: every taught shape classifies (vi-4399b3419c50)', () => {
  // splitAnswerBlocks only splits; classifyBlock runs per text block at render
  // time — so every assertion below reads the CLASSIFIED shape, never raw text.
  const blocks: any[] = shapes.splitAnswerBlocks(RICH_ANSWER_SAMPLE)
    .map((b: any) => (b.kind === 'text'
      ? { kind: 'classified', shape: shapes.classifyBlock(b.text) }
      : b));

  function kinds(): string[] {
    return blocks.map((b: any) => (b.kind === 'classified' ? b.shape.kind : b.kind));
  }

  function byKind(k: string): any[] {
    return blocks.filter((b: any, i: number) => kinds()[i] === k)
      .map((b: any) => (b.kind === 'classified' ? b.shape : b));
  }

  it('heading, list, table and code each survive into their own block', () => {
    assert.deepEqual(kinds(), [
      'heading', 'prose', 'prose', 'list', 'heading', 'table', 'code', 'prose',
    ]);
    assert.equal(byKind('heading')[0].text, 'Found the real bug');
    assert.equal(byKind('heading')[1].text, 'Where it stands');
    assert.equal(byKind('list').length, 1);
    assert.equal(byKind('list')[0].items.length, 2);
    assert.equal(byKind('code').length, 1);
  });

  it('the table keeps its header row and data rows', () => {
    const table = byKind('table')[0];
    assert.deepEqual(table.header, ['Conversation', 'State']);
    assert.deepEqual(table.rows, [['First thread', 'Clean'], ['Second thread', 'Clean']]);
  });

  it('formatting is never dropped or entity-escaped in the text pipeline', () => {
    // The RAW split (not the classified shapes — a prose shape carries no
    // text): every character of every paragraph survives the pipeline.
    const flat = JSON.stringify(shapes.splitAnswerBlocks(RICH_ANSWER_SAMPLE));
    // No transform may introduce HTML entities — the renderer draws literal
    // text through createTextNode, so an &amp; here would render double-escaped.
    for (const entity of ['&lt;', '&gt;', '&amp;', '&#']) {
      assert.ok(!flat.includes(entity), `blocks must not contain ${entity}`);
    }
    // The literal special characters and inline markers pass through
    // untouched (bold/link stripping happens later, only in the DOM layer).
    assert.ok(flat.includes("5 < 7 & 'quote'"));
    assert.ok(flat.includes('https://example.com/postmortem'));
    assert.ok(flat.includes('**What was cleared**'));
  });
});

// --- classifyBlock -----------------------------------------------------------

describe('classifyBlock: real corpus', () => {
  it('Strava label paragraph -> label-value', () => {
    assert.deepEqual(shapes.classifyBlock(STRAVA_LABEL), {
      kind: 'label-value', label: 'Strava Title:', body: 'Hills + Strides 7K',
    });
  });

  it('Strava Main two-dash block -> unordered list with lead', () => {
    assert.deepEqual(shapes.classifyBlock(STRAVA_MAIN), {
      kind: 'list', lead: 'Main',
      items: ['25m 163-189w', '4x (20s 221-252w / 100s 142-163w)'],
      ordered: false,
    });
  });

  it('Strava Warmup introduced single bullet -> unordered list', () => {
    assert.deepEqual(shapes.classifyBlock(STRAVA_WARMUP), {
      kind: 'list', lead: 'Warmup', items: ['10m 142-163w'], ordered: false,
    });
  });

  it('Swiggy intro+numbered list in one paragraph -> label-value whose body is an ordered list', () => {
    const shape = shapes.classifyBlock(SWIGGY_SAME_PARA);
    assert.equal(shape.kind, 'label-value');
    assert.equal(shape.label, SWIGGY_INTRO);
    const body = shapes.classifyBlock(shape.body);
    assert.equal(body.kind, 'list');
    assert.equal(body.ordered, true);
    assert.equal(body.items.length, 2);
  });

  it('the numbered list alone keeps classifying as an ordered list', () => {
    const shape = shapes.classifyBlock(SWIGGY_NUMBERED_LIST);
    assert.equal(shape.kind, 'list');
    assert.equal(shape.ordered, true);
    assert.equal(shape.items.length, 2);
  });

  it('the intro sentence alone is prose (label-value needs >=2 lines)', () => {
    assert.equal(shapes.classifyBlock(SWIGGY_INTRO).kind, 'prose');
  });
});

describe('classifyBlock: anti-regression', () => {
  it('a single mid-prose "1)" run never becomes a list', () => {
    assert.equal(shapes.classifyBlock(SINGLE_MID_PROSE).kind, 'prose');
  });

  it('a single numbered item alone never promotes (line-start rule is dash-only)', () => {
    assert.equal(shapes.classifyBlock(SINGLE_NUMBERED_ALONE).kind, 'prose');
  });

  it('times and distances never produce list marks', () => {
    assert.equal(shapes.classifyBlock(TIME_SAFE_A).kind, 'prose');
    assert.equal(shapes.classifyBlock(TIME_SAFE_B).kind, 'prose');
    const blocks = shapes.splitAnswerBlocks(TIME_SAFE_FULL);
    assert.equal(blocks.length, 1);
    assert.equal(shapes.classifyBlock(blocks[0].text).kind, 'prose');
  });

  it('a bold lead is not a bullet', () => {
    assert.equal(shapes.classifyBlock('**bold** text stays prose').kind, 'prose');
  });

  it('a dash glued to a number is not an item', () => {
    assert.equal(shapes.classifyBlock('Temperature was -5 degrees today').kind, 'prose');
  });

  it('a heading line is never a label even when it ends with a colon', () => {
    assert.deepEqual(shapes.classifyBlock('## Summary:\nbody text'), {
      kind: 'heading', text: 'Summary:', rest: 'body text',
    });
  });
});

describe('classifyBlock: line-start numbered lists (vi-4b9ccc9da3c6)', () => {
  it('a phrase-style numbered list with no trailing periods still promotes', () => {
    assert.deepEqual(shapes.classifyBlock(SHORT_NUMBERED_LIST), {
      kind: 'list', lead: '', items: ['Buy milk', 'Walk the dog', 'Call mom'], ordered: true,
    });
  });

  it('a lead line before a phrase-style numbered list is kept as the lead', () => {
    assert.deepEqual(shapes.classifyBlock(LED_NUMBERED_LIST), {
      kind: 'list', lead: 'Next steps', items: ['Buy milk', 'Walk the dog'], ordered: true,
    });
  });

  it('a single numbered item alone still never promotes (>=2 marks required)', () => {
    assert.equal(shapes.classifyBlock(SINGLE_NUMBERED_ALONE).kind, 'prose');
  });

  it('mid-line digit marks (not at column 0) never promote', () => {
    assert.equal(shapes.classifyBlock(SINGLE_MID_PROSE).kind, 'prose');
  });
});

describe('classifyBlock: bold-label lead above a dash list (t-311/D2)', () => {
  it('keeps the full label as lead and never folds item 1 into it', () => {
    assert.deepEqual(shapes.classifyBlock(BOLD_LABEL_DASH_LIST), {
      kind: 'list',
      lead: '**What is repaired now.**',
      items: ['item one.', 'item two.', 'item three.'],
      ordered: false,
    });
  });
});

describe('classifyBlock: tables and headings', () => {
  it('table with a separator row -> header + data rows', () => {
    assert.deepEqual(shapes.classifyBlock(TABLE_WITH_HEADER), {
      kind: 'table', header: ['Day', 'Km'], rows: [['Mon', '6.3']],
    });
  });

  it('headerless two-row table -> no header, both rows are data', () => {
    assert.deepEqual(shapes.classifyBlock(TABLE_HEADERLESS), {
      kind: 'table', header: null, rows: [['A', 'B'], ['1', '2']],
    });
  });

  // --- vi-1523ed6349b3: relaxed GFM rows + delimiter-anchored extraction ---

  it('vi-1523ed6349b3: the exact failing card paragraph is a table despite the missing trailing pipe', () => {
    const shape = shapes.classifyBlock(FAILING_TABLE_PARA);
    assert.equal(shape.kind, 'table');
    assert.deepEqual(shape.header, ['Item', 'Who moves']);
    assert.equal(shape.rows.length, 6);
    assert.deepEqual(
      shape.rows[5],
      ['Two project reports + knowledge essays (RPL pathway)', 'I draft, you review — not started'],
    );
  });

  it('vi-1523ed6349b3: the full failing card routes its table block to the table shape end to end', () => {
    const paras = shapes.splitAnswerBlocks(FAILING_TABLE_CARD)
      .filter((b) => b.kind === 'text').map((b) => b.text);
    assert.equal(paras.length, 5);
    assert.deepEqual(paras.map((p) => shapes.classifyBlock(p).kind),
      ['heading', 'prose', 'list', 'heading', 'table']);
  });

  it('a delimiter-anchored table under a prose lead extracts lead + table', () => {
    const shape = shapes.classifyBlock(
      'Per-employer gaps (none closed yet)\n| Employer | Missing |\n|---|---|\n| Globex | Relieving letter |');
    assert.equal(shape.kind, 'table');
    assert.equal(shape.lead, 'Per-employer gaps (none closed yet)');
    assert.deepEqual(shape.header, ['Employer', 'Missing']);
    assert.deepEqual(shape.rows, [['Globex', 'Relieving letter']]);
    assert.equal(shape.rest, undefined);
  });

  it('prose after the last row lands in rest', () => {
    const shape = shapes.classifyBlock(
      '| A | B |\n|---|---|\n| 1 | 2 |\nNote: totals are approximate.');
    assert.equal(shape.kind, 'table');
    assert.equal(shape.rest, 'Note: totals are approximate.');
  });

  it('GFM rows may also drop the trailing pipe on the header and separator stays a separator', () => {
    const shape = shapes.classifyBlock('| Day | Km\n|---|---|\n| Mon | 6.3');
    assert.equal(shape.kind, 'table');
    assert.deepEqual(shape.header, ['Day', 'Km']);
    assert.deepEqual(shape.rows, [['Mon', '6.3']]);
  });

  it('strict headerless tables (no separator) are unchanged', () => {
    assert.deepEqual(shapes.classifyBlock(TABLE_HEADERLESS), {
      kind: 'table', header: null, rows: [['A', 'B'], ['1', '2']],
    });
  });

  it('pipe-y math prose without a delimiter row never becomes a table', () => {
    assert.equal(shapes.classifyBlock('|x| = 2\n|y| = 3').kind, 'prose');
  });

  it('a lone delimiter row under prose does not anchor a headerless table', () => {
    assert.equal(shapes.classifyBlock('Stats\n---|---\nmore prose').kind, 'prose');
  });

  it('estimate counts relaxed rows; lead/rest count as prose lines', () => {
    assert.equal(shapes.estimateAnswerLines('| Item | Who |\n|---|---|\n| a | b'), 2);
    assert.equal(shapes.estimateAnswerLines('Intro\n| a | b |\n|---|---|\n| c | d |'), 3);
  });

  it('heading with a rest line splits text and rest', () => {
    assert.deepEqual(shapes.classifyBlock('## Summary\nBody text here.'), {
      kind: 'heading', text: 'Summary', rest: 'Body text here.',
    });
  });

  it('empty paragraph classifies as prose', () => {
    assert.equal(shapes.classifyBlock('').kind, 'prose');
  });
});

// --- looksStructured ---------------------------------------------------------

describe('looksStructured (the registration trigger)', () => {
  it('two colon-ending lines are structured', () => {
    assert.equal(shapes.looksStructured('A:\nB:'), true);
  });

  it('one line is never structured', () => {
    assert.equal(shapes.looksStructured('A:'), false);
    assert.equal(shapes.looksStructured(''), false);
  });

  it('a >=30% line-start item run in a prose block is structured (star bullets stay prose today)', () => {
    assert.equal(shapes.looksStructured('plain one\n* a\n* b'), true);
  });

  it('pipe-heavy prose is structured', () => {
    assert.equal(shapes.looksStructured('x | y | z | w\na | b | c | d'), true);
  });

  it('consistent indentation is structured', () => {
    assert.equal(shapes.looksStructured('  indented line\n  another one'), true);
  });

  it('ordinary two-line prose is not structured', () => {
    assert.equal(shapes.looksStructured('hello there\nsecond line'), false);
  });
});

// --- shapeFingerprint --------------------------------------------------------

describe('shapeFingerprint', () => {
  it('same shape, different words -> equal fingerprints', () => {
    const a = shapes.shapeFingerprint('A:\nsome words here\n- item one');
    const b = shapes.shapeFingerprint('B:\nother words go\n- item two');
    assert.equal(a, b);
    assert.equal(a, 'L1|P1|I1');
  });

  it('different shapes -> different fingerprints', () => {
    assert.notEqual(shapes.shapeFingerprint('plain words'), shapes.shapeFingerprint('Title:\nbody'));
  });

  it('run-length collapses repeats and is pipe-joined', () => {
    assert.equal(shapes.shapeFingerprint('x\ny\nz'), 'P3');
    assert.equal(shapes.shapeFingerprint('| a | b |\n| c | d |'), 'T2');
  });

  it('empty paragraph has an empty fingerprint', () => {
    assert.equal(shapes.shapeFingerprint(''), '');
  });
});

// --- stripAnswerMarkers ------------------------------------------------------

describe('stripAnswerMarkers', () => {
  it('unwraps bold, code and word-bounded emphasis', () => {
    assert.equal(shapes.stripAnswerMarkers('**bold** stays'), 'bold stays');
    assert.equal(shapes.stripAnswerMarkers('run `npm install` now'), 'run npm install now');
    assert.equal(shapes.stripAnswerMarkers('*em* and _em_'), 'em and em');
  });

  it('unwraps markdown links to their text', () => {
    assert.equal(shapes.stripAnswerMarkers('See [the guide](https://example.com/guide) now'), 'See the guide now');
    assert.equal(shapes.stripAnswerMarkers('[A](https://a.example) and [B](https://b.example)'), 'A and B');
    assert.equal(shapes.stripAnswerMarkers('empty [x]() parens still unwrap'), 'empty x parens still unwrap');
  });

  it('answerLead over a markdown link shows the link text, never the url', () => {
    assert.equal(
      shapes.answerLead('[Full itinerary](https://example.com/itinerary) covering both days is ready. Second sentence.'),
      'Full itinerary covering both days is ready. Second sentence.'
    );
  });

  it('drops stray ** and leaves unbalanced single markers literal', () => {
    assert.equal(shapes.stripAnswerMarkers('**stray** then ** strays'), 'stray then strays');
    assert.equal(shapes.stripAnswerMarkers('a * b * c stays literal'), 'a * b * c stays literal');
  });

  it('removes heading marks on any line and collapses whitespace', () => {
    assert.equal(shapes.stripAnswerMarkers('## Summary\nBody text'), 'Summary Body text');
    assert.equal(shapes.stripAnswerMarkers('Intro\n## Details\nMore'), 'Intro Details More');
    assert.equal(shapes.stripAnswerMarkers('a\n\nb\r\n\nc'), 'a b c');
  });

  it('removes line-start bullet markers (dash, dot, star) — the TIER_ONE_OVER lead depends on it', () => {
    assert.equal(shapes.stripAnswerMarkers('Fix plan\n- Step 1\n- Step 2'), 'Fix plan Step 1 Step 2');
    assert.equal(shapes.stripAnswerMarkers('• one\n• two'), 'one two');
    assert.equal(shapes.stripAnswerMarkers('* star bullet'), 'star bullet');
    assert.equal(shapes.stripAnswerMarkers('Temperature was -5 degrees'), 'Temperature was -5 degrees');
  });

  it('empty input stays empty', () => {
    assert.equal(shapes.stripAnswerMarkers(''), '');
    assert.equal(shapes.stripAnswerMarkers(null), '');
  });
});

// --- answerWordCount ---------------------------------------------------------

describe('answerWordCount', () => {
  it('counts whitespace-split words; empty input is 0', () => {
    assert.equal(shapes.answerWordCount(''), 0);
    assert.equal(shapes.answerWordCount('   \n  '), 0);
    assert.equal(shapes.answerWordCount('one two  three\nfour'), 4);
  });

  it('the queue one-liner has 23 words', () => {
    assert.equal(shapes.answerWordCount(QUEUE_ONE_LINER), 23);
  });

  it('the one-over boundary fixture has 47 words', () => {
    assert.equal(shapes.answerWordCount(TIER_ONE_OVER), 47);
  });
});

// --- estimateAnswerLines -------------------------------------------------------

describe('estimateAnswerLines', () => {
  it('queue one-liner: one prose paragraph of 129 stripped chars -> ceil(129/46) = 3', () => {
    assert.equal(shapes.estimateAnswerLines(QUEUE_ONE_LINER), 3);
  });

  it('code block counts raw lines; surrounding prose counts wrapped lines -> 3', () => {
    assert.equal(shapes.estimateAnswerLines(CODE_ESTIMATE), 3);
  });

  it('tables count header?1:0 + data rows', () => {
    assert.equal(shapes.estimateAnswerLines(TABLE_WITH_HEADER), 2);
    assert.equal(shapes.estimateAnswerLines(TABLE_HEADERLESS), 2);
  });

  it('lists count lead + one line per item', () => {
    assert.equal(shapes.estimateAnswerLines(LED_NUMBERED_LIST), 3);
  });

  it('boundary fixtures: lead + 14 items = 15; lead + 15 items = 16', () => {
    assert.equal(shapes.estimateAnswerLines(TIER_BOUNDARY_NOT_TIERED), 15);
    assert.equal(shapes.estimateAnswerLines(TIER_ONE_OVER), 16);
  });
});

// --- answerLead ----------------------------------------------------------------

describe('answerLead', () => {
  it('skips a stump opener (<40 chars) and stops at >=110 chars', () => {
    assert.equal(shapes.answerLead(LEAD_STUMP),
      'I investigated the failing deploy pipeline for the payments service by first reproducing the failure locally with a pinned checkout.');
  });

  it('merges sentences while lead <110 chars and total <=240', () => {
    assert.equal(shapes.answerLead(LEAD_MERGE),
      'The deploy did not fail from bad code this time. A rotated webhook secret never reached the running service. Redeploy now.');
  });

  it('an unterminated fragment is taken WHOLE — no cut, no ellipsis', () => {
    assert.equal(shapes.answerLead(LEAD_UNTERMINATED), LEAD_UNTERMINATED);
  });

  it('markers are stripped before the fragment walk', () => {
    assert.equal(shapes.answerLead(LEAD_MARKERS), 'Then code and emphasis here.');
  });

  it('empty input yields an empty lead', () => {
    assert.equal(shapes.answerLead(''), '');
  });

  it('a first sentence longer than 160 chars splits at its true end and is taken whole (no ellipsis)', () => {
    const longFirst = ('word ' + 'x'.repeat(200)).trim() + '. Second sentence here.';
    // "word xxxxx...xxx." is 206 chars; terminator beyond the old 160 window.
    assert.equal(shapes.answerLead(longFirst), longFirst.slice(0, longFirst.indexOf('. ') + 1));
    assert.ok(!shapes.answerLead(longFirst).includes('…'));
  });

  it('no fixture lead ever ends with a trimming ellipsis', () => {
    for (const fx of [LEAD_STUMP, LEAD_MERGE, LEAD_UNTERMINATED, LEAD_MARKERS]) {
      assert.ok(!shapes.answerLead(fx).endsWith('…'));
    }
  });
});

// --- answerTier ----------------------------------------------------------------

describe('answerTier', () => {
  it('empty input never tiers', () => {
    assert.deepEqual(shapes.answerTier(''), { tiered: false, lead: '', words: 0 });
  });

  it('3 estimated lines is not tiered; lead/words stay unpopulated', () => {
    assert.deepEqual(shapes.answerTier(QUEUE_ONE_LINER), { tiered: false, lead: '', words: 0 });
  });

  it('exactly at the threshold (15) is not tiered', () => {
    assert.deepEqual(shapes.answerTier(TIER_BOUNDARY_NOT_TIERED), { tiered: false, lead: '', words: 0 });
  });

  it('one line over the threshold (16) tiers, with lead and words populated', () => {
    assert.deepEqual(shapes.answerTier(TIER_ONE_OVER), {
      tiered: true,
      lead: 'Fix plan Step 1 Step 2 Step 3 Step 4 Step 5 Step 6 Step 7 Step 8 Step 9 Step 10 Step 11 Step 12 Step 13 Step 14 Step 15',
      words: 47,
    });
  });
});

// --- raw-html lane (2026-09-14, the free-form lane) ---------------------------

const RAW_HTML_ONE = 'Before the chart\n:::raw-html\n<p class="price">Hi</p>\n:::\nafter all';
const RAW_HTML_UNTERMINATED = 'lead\n:::raw-html\n<p>never closed';
const RAW_HTML_TWICE =
  ':::raw-html\n<p>one</p>\n:::\nmiddle\n\n:::raw-html\n<table class="matrix"><tr><td>2</td></tr></table>\n:::';

describe('splitAnswerBlocks: :::raw-html fences', () => {
  it('extracts a raw-html run, prose around it renders as text blocks', () => {
    assert.deepEqual(shapes.splitAnswerBlocks(RAW_HTML_ONE), [
      { kind: 'text', text: 'Before the chart' },
      { kind: 'raw-html', html: '<p class="price">Hi</p>' },
      { kind: 'text', text: 'after all' },
    ]);
  });

  it('a second marker renders a second frame block', () => {
    const blocks = shapes.splitAnswerBlocks(RAW_HTML_TWICE);
    assert.deepEqual(blocks, [
      { kind: 'raw-html', html: '<p>one</p>' },
      { kind: 'text', text: 'middle' },
      { kind: 'raw-html', html: '<table class="matrix"><tr><td>2</td></tr></table>' },
    ]);
  });

  it('non-marker content is untouched — ::: alone and :::raw-html+suffix stay text', () => {
    assert.deepEqual(shapes.splitAnswerBlocks('a\n:::\nb'), [{ kind: 'text', text: 'a\n:::\nb' }]);
    assert.deepEqual(shapes.splitAnswerBlocks(':::raw-htmlx'), [{ kind: 'text', text: ':::raw-htmlx' }]);
    assert.deepEqual(shapes.splitAnswerBlocks('plain prose only'), [{ kind: 'text', text: 'plain prose only' }]);
  });

  it('the html body is kept verbatim, including fenced backtick lines', () => {
    const blocks = shapes.splitAnswerBlocks(':::raw-html\n<p>a</p>\n```\ncode\n```\n:::\ntail');
    assert.deepEqual(blocks, [
      { kind: 'raw-html', html: '<p>a</p>\n```\ncode\n```' },
      { kind: 'text', text: 'tail' },
    ]);
  });

  it('an unterminated raw-html fence takes the rest of the text as html', () => {
    assert.deepEqual(shapes.splitAnswerBlocks(RAW_HTML_UNTERMINATED), [
      { kind: 'text', text: 'lead' },
      { kind: 'raw-html', html: '<p>never closed' },
    ]);
  });

  it('CRLF normalizes before raw-html line logic too', () => {
    const blocks = shapes.splitAnswerBlocks(':::raw-html\r\n<b>x</b>\r\n:::\r\ntail');
    assert.deepEqual(blocks, [
      { kind: 'raw-html', html: '<b>x</b>' },
      { kind: 'text', text: 'tail' },
    ]);
  });
});

describe('rawHtmlFrameDocument (the route payload and over-cap srcdoc fallback)', () => {
  it('carries the frame CSP meta: inline style/script only, zero network', () => {
    const doc = shapes.rawHtmlFrameDocument('<p>x</p>');
    assert.ok(doc.includes('http-equiv="Content-Security-Policy"'));
    assert.ok(doc.includes(shapes.RAW_FRAME_CSP));
    assert.equal(shapes.RAW_FRAME_CSP, "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'");
    // Offline guarantee: no external reference of any kind is emitted.
    assert.ok(!/https?:\/\//.test(doc));
  });

  it('wraps the model html VERBATIM (never escaped) after the base style', () => {
    const html = '<div class="w"><script>1</script></div>';
    const doc = shapes.rawHtmlFrameDocument(html);
    assert.ok(doc.endsWith('</body></html>'));
    assert.ok(doc.includes('<body>' + html + '</body>'));
  });

  it('the base style is dark-mode aware: color-scheme + transparent background', () => {
    assert.ok(shapes.RAW_FRAME_BASE_CSS.includes('color-scheme:light dark'));
    assert.ok(shapes.RAW_FRAME_BASE_CSS.includes('background:transparent'));
  });
});

// --- WebRTC guard + dns-prefetch strip (U-EXFIL ⚑U-DEC-1, 2026-11-27) -------
// The frame runs the route's inline-script CSP, so a model payload CAN run —
// and demonstrably reached a STUN/TURN collector. rawHtmlFrameDocument (the
// SINGLE builder both render paths share) now prepends a WebRTC-killing guard
// script and an x-dns-prefetch-control meta, and strips prefetch-family
// <link> tags from the model html before the body concat.

describe('rawHtmlFrameDocument: WebRTC guard + dns-prefetch strip (U-EXFIL ⚑U-DEC-1)', () => {
  // Pin the NEW head prefix once (not the whole doc, so guard-body edits do
  // not churn this test): charset, then dns-prefetch off, THEN everything else.
  const HEAD_PREFIX = '<!doctype html><html><head><meta charset="utf-8">'
    + '<meta http-equiv="x-dns-prefetch-control" content="off">';
  const RTC_NAMES = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate', 'RTCSessionDescription'];

  it('head opens charset + dns-prefetch-off meta; CSP meta and style follow in that order, before any model html; the ROUTE payload carries NO guard script (round 4: the server injects it)', () => {
    const doc = shapes.rawHtmlFrameDocument('<p>model</p>');
    assert.ok(doc.startsWith(HEAD_PREFIX), 'head must open with charset + x-dns-prefetch-control off, got: ' + doc.slice(0, 120));
    const csp = doc.indexOf('http-equiv="Content-Security-Policy"');
    const styleOpen = doc.indexOf('<style>');
    const model = doc.indexOf('<p>model</p>');
    assert.ok(csp > HEAD_PREFIX.length - 1, 'the CSP meta stays in the head');
    assert.ok(styleOpen > csp, 'the base style follows the CSP meta');
    assert.ok(model > styleOpen, 'the model html comes after the head');
    const headEnd = doc.indexOf('</head>');
    assert.equal(doc.slice(0, headEnd).includes('<script'), false,
      'the route payload head carries no script — the guard rides server-side now (round 4)');
    assert.ok(doc.endsWith('</body></html>'));
  });

  it('the srcdoc fallback still carries the guard FIRST in its head, RAW_FRAME_GUARD verbatim, and nowhere else', () => {
    const doc = shapes.rawHtmlFrameSrcdoc('<p>x</p>');
    const at = doc.indexOf('<script>');
    assert.ok(at !== -1, 'a guard script exists');
    assert.ok(doc.startsWith(shapes.RAW_FRAME_GUARD, at + '<script>'.length),
      'the first script is exactly the pinned guard source');
    assert.equal(typeof shapes.RAW_FRAME_GUARD, 'string');
    assert.ok(shapes.RAW_FRAME_GUARD.includes('RTCPeerConnection'));
    // exactly one guard copy: the srcdoc carries it once, the route payload not at all
    assert.equal(shapes.rawHtmlFrameDocument('<p>x</p>').includes(shapes.RAW_FRAME_GUARD), false,
      'the route payload must not carry the guard text (it eats the d budget — round 4)');
  });

  it('strips every prefetch-family link rel: all five tokens, any tag/attr case, any quoting, multi-token rel', () => {
    const cases = [
      '<link rel="dns-prefetch" href="//a.invalid">',
      '<link rel="preconnect" href="//a.invalid">',
      '<link rel="prefetch" href="//a.invalid">',
      '<link rel="prerender" href="//a.invalid">',
      '<link rel="preload" href="//a.invalid">',
      '<LINK REL=DNS-PREFETCH HREF=//a.invalid>',
      "<link rel='preconnect' href='//a.invalid'>",
      '<link rel="dns-prefetch preconnect" href="//a.invalid">',
    ];
    for (const c of cases) {
      assert.equal(shapes.stripFrameLinks('x' + c + 'y'), 'xy', 'must strip: ' + c);
    }
    const doc = shapes.rawHtmlFrameDocument('<p>x</p>' + cases.join(''));
    assert.ok(!doc.includes('<link'), 'no link tag survives in the frame document');
    assert.ok(doc.includes('<p>x</p>'), 'the surrounding html is untouched');
  });

  it('a stylesheet/icon link survives untouched and link-free html is byte-identical', () => {
    const keep = '<link rel="stylesheet" href="data:text/css,.x{}"><link REL="icon" href="x.ico">';
    assert.equal(shapes.stripFrameLinks(keep), keep);
    const plain = '<p>a</p><div class="w">b &amp; c</div>';
    assert.equal(shapes.stripFrameLinks(plain), plain);
  });

  it('an ordinary card rides through byte-identical: the body region is the model html verbatim', () => {
    const html = '<div class="card"><h3>Done</h3><p>25m 163-189w</p><script>1+1</script></div>';
    const doc = shapes.rawHtmlFrameDocument(html);
    assert.ok(doc.endsWith('</body></html>'));
    const body = doc.slice(doc.indexOf('<body>') + '<body>'.length, doc.length - '</body></html>'.length);
    assert.equal(body, html, 'the body region is the model html byte-for-byte');
    assert.ok(doc.includes(shapes.RAW_FRAME_CSP), 'the frame CSP meta is unchanged');
  });

  it('guard semantics in a stub window: RTC names frozen + throwing, tamper fails, child realm neutered via the hooked getter', () => {
    function makeWindow(): any {
      const win: any = {
        document: {
          addEventListener() { /* stub */ },
          createElement() { return {}; },
          querySelectorAll() { return []; },
        },
      };
      for (const n of RTC_NAMES) win[n] = function () { /* live stand-in */ };
      return win;
    }
    const win = makeWindow();
    // Stub frame element class: contentWindow lives as a getter on the
    // prototype (the surface the guard hooks to reach child realms).
    const IFrame: any = function () { /* stub class */ };
    Object.defineProperty(IFrame.prototype, 'contentWindow', {
      configurable: true,
      enumerable: true,
      get() { return (this as any).__cw || null; },
    });
    win.HTMLIFrameElement = IFrame;
    const child = makeWindow(); // the would-be nested realm
    const el = Object.create(IFrame.prototype) as any;
    el.__cw = child;

    assert.equal(typeof new win.RTCPeerConnection(), 'object', 'pre-guard sanity: the stub constructor is live');
    new Function('window', shapes.RAW_FRAME_GUARD)(win);

    // Every name: non-writable + non-configurable, and constructing throws.
    for (const n of RTC_NAMES) {
      const d = Object.getOwnPropertyDescriptor(win, n);
      assert.ok(d, n + ' still present as a throwing trap');
      assert.equal(d!.writable, false, n + ' non-writable');
      assert.equal(d!.configurable, false, n + ' non-configurable');
      assert.throws(() => new win[n](), n + ' construction throws');
    }
    // Tamper leg: delete, redefine, writable redefine — all fail.
    assert.throws(() => { delete win.RTCPeerConnection; }, 'delete of the frozen trap must fail');
    assert.throws(() => Object.defineProperty(win, 'RTCPeerConnection', { value: function () { /* x */ } }), 'redefine must fail');
    assert.throws(() => Object.defineProperty(win, 'RTCPeerConnection', { value: function () { /* x */ }, writable: true, configurable: true }), 'writable redefine must fail');
    // Child realm: reading el.contentWindow runs the hooked getter, which
    // kills the child window before the payload ever sees it.
    const got = el.contentWindow;
    assert.equal(got, child, 'the hooked getter still yields the child window');
    assert.throws(() => new got.RTCPeerConnection(), 'the child realm RTCPeerConnection is neutered');
    assert.equal(Object.getOwnPropertyDescriptor(child, 'RTCPeerConnection')!.configurable, false, 'child trap is frozen too');
  });

  // A real realm keeps its RTC constructors as WebIDL accessors on the realm
  // prototype, and a child realm can mint a GRANDchild (depth 2) whose
  // prototypes the top realm's kit never touched — so this harness models a
  // three-realm chain with prototype accessors (2026-11-27 review of the
  // first guard draft, which froze own properties and hooked only the top
  // realm's prototypes).
  function makeRealm(): any {
    const proto: any = {};
    const live: any = {};
    for (const n of RTC_NAMES) {
      live[n] = function () { /* live stand-in */ };
      Object.defineProperty(proto, n, {
        configurable: true,
        enumerable: true,
        get() { return live[n]; },
        set() { /* stock setter stand-in */ },
      });
    }
    const doc: any = {
      handlers: [] as any[],
      addEventListener(type: string, fn: any) { doc.handlers.push([type, fn]); },
      createElement() { return {}; },
      querySelectorAll() { return []; },
    };
    const win: any = Object.create(proto);
    win.document = doc;
    win.Object = Object; // a real realm always exposes its (pristine) Object
    const IFrame: any = function () { /* stub class */ };
    Object.defineProperty(IFrame.prototype, 'contentWindow', {
      configurable: true,
      enumerable: true,
      get() { return (this as any).__cw || null; },
    });
    win.HTMLIFrameElement = IFrame;
    return { win, proto, IFrame, doc };
  }

  it('closes the realm-PROTOTYPE channel and installs the kit INDUCTIVELY down a child -> grandchild chain', () => {
    const top = makeRealm();
    const child = makeRealm();
    const gc = makeRealm();
    const el = Object.create(top.IFrame.prototype) as any;
    el.__cw = child.win;
    const el2 = Object.create(child.IFrame.prototype) as any;
    el2.__cw = gc.win;

    new Function('window', shapes.RAW_FRAME_GUARD)(top.win);

    // 1. The prototype channel: Object.getPrototypeOf(window)["RTCPeerConnection"]
    //    must not yield a live constructor (an own-property kill alone leaves
    //    this live and the payload bypasses everything).
    for (const n of RTC_NAMES) {
      const d = Object.getOwnPropertyDescriptor(top.proto, n);
      assert.ok(d && d.configurable === false, n + ': the realm-prototype accessor must be non-configurable');
      assert.throws(() => top.proto[n], n + ': prototype-channel access must throw');
    }
    // 2. Depth 2: the child realm received the full kit inductively, so its
    //    OWN IFrame prototype is hooked and reading the grandchild's
    //    contentWindow neuters a realm the top realm never touched.
    const cw = el.contentWindow;
    assert.equal(cw, child.win, 'the hooked getter still yields the child window');
    assert.throws(() => new cw.RTCPeerConnection(), 'child realm construction throws');
    const cw2 = el2.contentWindow;
    assert.equal(cw2, gc.win, 'the CHILD kit hooks the grandchild path');
    assert.throws(() => new cw2.RTCPeerConnection(), 'grandchild realm construction throws');
    // 3. The child realm's prototype channel is closed too.
    assert.throws(() => child.proto.RTCPeerConnection, 'child realm prototype access throws');
  });

  it('the capture-phase load listener scrubs iframe ELEMENT targets (late-load backstop)', () => {
    const r = makeRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const loads = r.doc.handlers.filter((h: any) => h[0] === 'load');
    assert.ok(loads.length >= 1, 'a capture-phase load listener is registered');
    const el = Object.create(r.IFrame.prototype) as any;
    el.tagName = 'IFRAME';
    el.__cw = makeRealm().win;
    for (const h of loads) { try { h[1]({ target: el }); } catch { /* the listener must never break the page */ } }
    assert.throws(() => new el.__cw.RTCPeerConnection(), 'the load listener neuters the target element\'s realm');
  });

  it('scrubs prefetch-family LINK elements (script-injected beacons) and leaves stylesheet/icon links untouched', () => {
    // The C2-demonstrated DNS beacon was createElement('link')+append — the
    // builder strip cannot see it, so the guard's sweep/scrub surface must
    // defang prefetch-family link ELEMENTS (E2E: netlog scriptDns/scriptPre).
    function makeLink(rel: string | null): any {
      const removed: string[] = [];
      return {
        tagName: 'LINK',
        removed,
        getAttribute(n: string) { return n === 'rel' ? rel : null; },
        removeAttribute(n: string) { removed.push(n); },
      };
    }
    const r = makeRealm();
    const beacon = makeLink('preconnect');
    const beacon2 = makeLink('dns-prefetch');
    const honest = makeLink('stylesheet');
    r.doc.querySelectorAll = () => [beacon, beacon2, honest];
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    assert.deepEqual(beacon.removed.sort(), ['href', 'rel'], 'preconnect link must lose href+rel');
    assert.deepEqual(beacon2.removed.sort(), ['href', 'rel'], 'dns-prefetch link must lose href+rel');
    assert.deepEqual(honest.removed, [], 'stylesheet link must survive untouched');
  });
});

// --- document.write/writeln/open kill (U-EXFIL ROUND 7, 2026-11-27) ----------
// F4 (round-6 verify): a prefetch link split across two document.write calls
// has no complete tag in any single sanitized argument — the parser completes
// it across the write boundary and the MutationObserver loses the resolver
// race. The ruling removes the CAPABILITY instead of buffering: write,
// writeln and open throw a fixed inert error, pinned on the Document
// prototype AND the document instance, frozen like the rest of the guard,
// reached identically via call/apply/bind, and in every nested same-origin
// realm the kit covers. These pins use a realm whose document has a REAL
// prototype level (the surface the guard patches), unlike the flat makeRealm
// doc above.
describe('RAW_FRAME_GUARD: document.write/writeln/open are frozen throwers (U-EXFIL round 7)', () => {
  const WRITE_NAMES = ['write', 'writeln', 'open'];

  function makeDocRealm(): any {
    // the Document-prototype level: live write/writeln/open stand-ins, the
    // surface a real realm's Document.prototype presents to the guard
    const docProto: any = {
      write() { /* live stand-in */ },
      writeln() { /* live stand-in */ },
      open() { return {}; },
    };
    const doc: any = Object.create(docProto);
    doc.handlers = [] as any[];
    doc.addEventListener = function (type: string, fn: any) { doc.handlers.push([type, fn]); };
    doc.createElement = function () { return {}; };
    doc.querySelectorAll = function () { return []; };
    doc.body = { appendChild() { /* stub */ } };
    const win: any = { document: doc, Object };
    const IFrame: any = function () { /* stub class */ };
    Object.defineProperty(IFrame.prototype, 'contentWindow', {
      configurable: true,
      enumerable: true,
      get() { return (this as any).__cw || null; },
    });
    win.HTMLIFrameElement = IFrame;
    return { win, doc, docProto, IFrame };
  }

  it('pins write, writeln and open as non-writable non-configurable throwers on the Document prototype AND the instance', () => {
    const r = makeDocRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    for (const n of WRITE_NAMES) {
      const protoDesc = Object.getOwnPropertyDescriptor(r.docProto, n);
      assert.ok(protoDesc, n + ': prototype slot still present');
      assert.equal(protoDesc!.writable, false, n + ': prototype non-writable');
      assert.equal(protoDesc!.configurable, false, n + ': prototype non-configurable');
      assert.throws(() => (r.docProto as any)[n](), n + ': prototype call throws');
      const ownDesc = Object.getOwnPropertyDescriptor(r.doc, n);
      assert.ok(ownDesc, n + ': instance own slot pinned (an own shadow cannot restore the live method)');
      assert.equal(ownDesc!.writable, false, n + ': instance non-writable');
      assert.equal(ownDesc!.configurable, false, n + ': instance non-configurable');
      assert.throws(() => (r.doc as any)[n](), n + ': instance call throws');
    }
    // the rest of the surface is untouched: the honest DOM API keeps working
    assert.equal(typeof r.doc.createElement, 'function', 'createElement stays available');
  });

  it('the kill survives Function.prototype.call/apply/bind and delete/redefine tampering', () => {
    const r = makeDocRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    for (const n of WRITE_NAMES) {
      const f = (r.doc as any)[n];
      assert.throws(() => f.call(r.doc), n + '.call throws');
      assert.throws(() => f.apply(r.doc, []), n + '.apply throws');
      assert.throws(() => f.bind(r.doc)(), n + '.bind(...)( ) throws');
      assert.throws(() => { delete (r.doc as any)[n]; }, n + ': delete of the instance pin must fail');
      assert.throws(() => Object.defineProperty(r.doc, n, { value: function () { /* live */ }, writable: true, configurable: true }),
        n + ': instance redefine must fail');
      assert.throws(() => Object.defineProperty(r.docProto, n, { value: function () { /* live */ }, writable: true, configurable: true }),
        n + ': prototype redefine must fail');
    }
  });

  it('a nested same-origin realm handed over through the hooked contentWindow getter gets the same write/writeln/open kill', () => {
    const top = makeDocRealm();
    const child = makeDocRealm();
    const el = Object.create(top.IFrame.prototype) as any;
    el.__cw = child.win;
    new Function('window', shapes.RAW_FRAME_GUARD)(top.win);
    const cw = el.contentWindow;
    assert.equal(cw, child.win, 'the hooked getter still yields the child window');
    for (const n of WRITE_NAMES) {
      assert.throws(() => (cw.document as any)[n](), 'child realm ' + n + ' throws');
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(cw.document), n);
      assert.ok(d && d.configurable === false, 'child realm ' + n + ' prototype pin is frozen');
    }
  });
});

// --- nested-frame strip + runtime block (U-EXFIL ROUND 2, 2026-11-27) --------
// Round 1 measured (REPORT §8) that every child iframe of the sandboxed frame
// is a FRESH OPAQUE origin no frame-level script can reach, and its child and
// grandchild legs still exfiltrated (9+9+18 TURN arrivals on the guarded
// build). The round-2 ruling (orchestrator, 03:11Z, binding): raw-html
// cards may NOT contain nested browsing contexts. Two layers, both tested
// here red-first on the 3e0a5bc builder: (1) the builder drops every
// iframe/frame/frameset/object/embed/portal/fencedframe ELEMENT from the
// model html before the body concat (stripNestedFrames — both render paths
// share the one builder); (2) the guard blocks RUNTIME creation in the frame
// realm — createElement/createElementNS throw for those names, the
// string-taking insertion APIs (innerHTML/outerHTML setters,
// insertAdjacentHTML, setHTML[Unsafe], Range.createContextualFragment,
// DOMParser.parseFromString for html types, document.write/writeln) sanitize
// the string, insertion methods deep-scrub fragments (template-content
// clones), document.open() re-arms the backstops on the NEW document, and a
// MutationObserver sweep removes anything that still materializes. Every
// guard patch lands frozen (non-configurable, non-writable).
describe('rawHtmlFrameDocument: nested-frame strip + runtime block (U-EXFIL round 2)', () => {
  const NESTED = ['iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe'];
  const RTC_NAMES = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate', 'RTCSessionDescription'];

  it('exposes stripNestedFrames as a function', () => {
    assert.equal(typeof shapes.stripNestedFrames, 'function');
  });

  it('strips every nested-frame element name: paired (content gone), any case/quoting, self-closing, unpaired', () => {
    const cases = [
      '<iframe srcdoc="&lt;script&gt;x()&lt;/script&gt;"></iframe>',
      '<IFRAME SRCDOC=x></IFRAME>',
      "<iFrAmE srcdoc='a'></iFrAmE>",
      '<iframe srcdoc=x>', // unpaired start tag
      '<frame src="a"></frame>',
      '<frameset cols="1"><frame src="a"></frameset>',
      '<object data="x">fallback text</object>',
      '<object data=x>',
      '<embed src="x">',
      '<embed src=x />', // self-closing void form
      '<portal src="https://x.invalid"></portal>',
      '<portal src=y>',
      '<fencedframe config=\'{"k":1}\'></fencedframe>',
      '<fencedframe config=x>',
    ];
    for (const c of cases) {
      assert.equal(shapes.stripNestedFrames('a' + c + 'b'), 'ab', 'must strip: ' + c);
    }
  });

  it('a nested open leaves only a stray end tag, which the second pass removes', () => {
    assert.equal(shapes.stripNestedFrames('<iframe a><iframe b></iframe>c</iframe>d'), 'cd');
    assert.equal(shapes.stripNestedFrames('<object>x</object>y'), 'y');
  });

  it('honest html — including tags that merely start with a nested name and iframe-shaped TEXT — survives byte-identical', () => {
    const honest = '<p class="w">a</p><div data-x="&lt;iframe&gt;">&lt;iframe&gt; as text</div><embedded><iframey></iframey>';
    assert.equal(shapes.stripNestedFrames(honest), honest);
  });

  it('the frame document body carries no nested-frame tag, and the route payload strips identically (ONE builder, both paths)', () => {
    const stuffed = NESTED.map((t) => `<${t} srcdoc="x"><p>inner-${t}</p></${t}>`).join('') + '<p>honest</p>';
    const doc = shapes.rawHtmlFrameDocument(stuffed);
    const body = doc.slice(doc.indexOf('<body>') + '<body>'.length, doc.length - '</body></html>'.length);
    for (const t of NESTED) assert.ok(!body.includes('<' + t), 'no <' + t + ' in the body');
    assert.ok(body.includes('<p>honest</p>'), 'the surrounding honest html survives');
    const src = shapes.rawHtmlFrameSrc(stuffed);
    assert.ok(typeof src === 'string', 'a small stuffed card still rides the route');
    const decoded = Buffer.from(String(src).slice('/frames/raw?d='.length), 'base64url').toString('utf8');
    assert.equal(decoded, doc, 'route encode and srcdoc fallback share the ONE stripped builder output');
  });

  // A DOM-shaped stub realm for the runtime pins: the document lives on a
  // DocProto (Chrome shape — the guard patches realm-prototype members so a
  // post-document.open() document, a NEW object of the same class, inherits
  // them), Element/Node prototypes with the string-insertion members, and a
  // MutationObserver recorder. Never Object.prototype: the patches must land
  // on the stub realm's own prototypes.
  function makeDomRealm(): any {
    const DocProto: any = {
      createElement(tag: string) { return { tagName: String(tag).toUpperCase() }; },
      createElementNS(_ns: string, tag: string) { return { tagName: String(tag).toUpperCase() }; },
      write() { /* stock stand-in */ },
      writeln() { /* stock stand-in */ },
      open() { return Object.create(DocProto); },
      addEventListener(type: string, fn: any) { (this.handlers ||= []).push([type, fn]); },
      querySelectorAll() { return []; },
    };
    const doc: any = Object.create(DocProto);
    const proto: any = {};
    for (const n of RTC_NAMES) {
      const live = function () { /* live stand-in */ };
      Object.defineProperty(proto, n, { configurable: true, enumerable: true, get() { return live; }, set() { /* x */ } });
    }
    const win: any = Object.create(proto);
    win.Object = Object;
    win.document = doc;
    const ElementP: any = {};
    Object.defineProperty(ElementP, 'innerHTML', {
      configurable: true, enumerable: true,
      get() { return (this as any).__html || ''; },
      set(v: string) { (this as any).__html = v; },
    });
    Object.defineProperty(ElementP, 'outerHTML', {
      configurable: true, enumerable: true,
      get() { return (this as any).__html2 || ''; },
      set(v: string) { (this as any).__html2 = v; },
    });
    ElementP.insertAdjacentHTML = function (pos: string, html: string) { ((this as any).__adj ||= []).push([pos, html]); };
    ElementP.setHTMLUnsafe = function (html: string) { (this as any).__html = html; };
    win.Element = { prototype: ElementP };
    win.Node = {
      prototype: {
        appendChild(...kids: any[]) { ((this as any).__apLog ||= []).push(...kids); return kids[0]; },
      },
    };
    win.Range = {
      prototype: {
        createContextualFragment(html: string) { ((this as any).__cfLog ||= []).push(html); return { frag: html }; },
      },
    };
    const DOMParserCtor = function DOMParser(this: any) { /* stub class */ };
    DOMParserCtor.prototype.parseFromString = function (s: string, t: string) { return { s, t }; };
    win.DOMParser = DOMParserCtor;
    win.HTMLIFrameElement = function () { /* stub class */ };
    Object.defineProperty(win.HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true, enumerable: true, get() { return (this as any).__cw || null; },
    });
    return { win, proto, doc, DocProto, ElementP };
  }

  function makeIfrEl(): any {
    return { tagName: 'IFRAME', removed: false, remove() { (this as any).removed = true; } };
  }

  it('createElement/createElementNS throw for every nested-frame name (any case, prefixed local names), still work for honest names, and the patch is frozen', () => {
    const r = makeDomRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    for (const t of NESTED) {
      assert.throws(() => r.doc.createElement(t), t + ' must throw');
      assert.throws(() => r.doc.createElement(t.toUpperCase()), t.toUpperCase() + ' must throw');
      assert.throws(() => r.doc.createElementNS('http://www.w3.org/1999/xhtml', t), 'createElementNS ' + t + ' must throw');
      assert.throws(() => r.doc.createElementNS('ns', 'svg:' + t), 'createElementNS prefixed ' + t + ' must throw');
    }
    assert.equal(r.doc.createElement('div').tagName, 'DIV', 'honest createElement still works');
    const dpd = Object.getOwnPropertyDescriptor(r.DocProto, 'createElement');
    assert.equal(dpd!.writable, false, 'createElement patch non-writable');
    assert.equal(dpd!.configurable, false, 'createElement patch non-configurable');
    assert.throws(() => { (r.DocProto as any).createElement = function () { /* x */ }; }, 'overwrite of the frozen patch must fail');
  });

  it('innerHTML/outerHTML setters, insertAdjacentHTML, setHTMLUnsafe and Range.createContextualFragment sanitize the string', () => {
    const r = makeDomRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const el: any = Object.create(r.ElementP);
    el.innerHTML = '<iframe srcdoc="x"></iframe><p>k</p>';
    assert.equal(el.__html, '<p>k</p>', 'innerHTML loses the iframe element');
    el.outerHTML = '<embed src="x"><b>t</b>';
    assert.equal(el.__html2, '<b>t</b>', 'outerHTML loses the embed element');
    el.insertAdjacentHTML('beforeend', '<object data="x">fb</object><i>j</i>');
    assert.equal(el.__adj[0][1], '<i>j</i>', 'insertAdjacentHTML string is sanitized');
    el.setHTMLUnsafe('<portal src="x"></portal><u>q</u>');
    assert.equal(el.__html, '<u>q</u>', 'setHTMLUnsafe string is sanitized');
    const range: any = Object.create(r.win.Range.prototype);
    range.createContextualFragment('<fencedframe config=x></fencedframe><em>e</em>');
    assert.equal(range.__cfLog[0], '<em>e</em>', 'createContextualFragment string is sanitized');
  });

  it('DOMParser.parseFromString sanitizes text/html input and leaves other mime types untouched (adoption-safe at parse time)', () => {
    const r = makeDomRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const dp = new r.win.DOMParser();
    const h = dp.parseFromString('<iframe srcdoc="x"></iframe><p>k</p>', 'text/html');
    assert.equal(h.s, '<p>k</p>');
    const x = dp.parseFromString('<root><iframe/></root>', 'application/xml');
    assert.equal(x.s, '<root><iframe/></root>', 'non-html parse input untouched');
  });

  it('the write/writeln parser-stream path is REMOVED outright: every call throws and nothing reaches the stream (round 7 — the per-argument sanitize contract cannot see the F4 cross-call concatenation)', () => {
    const r = makeDomRealm();
    const writes: any[] = [];
    r.DocProto.write = function (...a: any[]) { writes.push(a); };
    r.DocProto.writeln = function (...a: any[]) { writes.push(a); };
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    assert.throws(() => r.doc.write('<iframe srcdoc=x></iframe><p>a</p>', '<embed src=y>'), 'write throws');
    assert.throws(() => r.doc.writeln('<object data=z>fb</object>', 'plain'), 'writeln throws');
    assert.equal(writes.length, 0, 'the live stand-ins never ran — no argument reached the parser stream, not even partially');
  });

  it('the MutationObserver backstop REMOVES any nested-frame element that still materializes', () => {
    const r = makeDomRealm();
    const made: any[] = [];
    r.win.MutationObserver = function (cb: any) { this.cb = cb; made.push(this); };
    (r.win.MutationObserver as any).prototype.observe = function (t: any, o: any) { (this.observed ||= []).push([t, o]); };
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    assert.equal(made.length, 1, 'one MO armed on the document');
    assert.equal(made[0].observed[0][0], r.doc, 'observing the frame document');
    const ifr = makeIfrEl();
    const obj = { tagName: 'OBJECT', removed: false, remove() { this.removed = true; } };
    r.doc.querySelectorAll = () => [ifr, obj];
    made[0].cb([{ target: r.doc }]);
    assert.ok(ifr.removed, 'the iframe element is removed');
    assert.ok(obj.removed, 'the object element is removed');
  });

  it('open() throws — the write-after-load reset path is closed at its source, no second backstop set is ever needed (round 7)', () => {
    const r = makeDomRealm();
    const made: any[] = [];
    r.win.MutationObserver = function (this: any, cb: any) { this.cb = cb; made.push(this); };
    (r.win.MutationObserver as any).prototype.observe = function (this: any, t: any) { (this.observed ||= []).push(t); };
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    assert.equal(made.length, 1);
    assert.throws(() => r.doc.open(), 'open throws on the frame document');
    assert.throws(() => r.DocProto.open(), 'open throws at the prototype level');
    assert.equal(made.length, 1, 'no reset can happen, so no second MO is armed');
    assert.equal((r.doc.handlers || []).filter((h: any) => h[0] === 'load').length >= 1, true, 'the original capture-phase load listener stays armed');
  });

  it('insertion methods deep-scrub their argument: a template-content fragment carrying an iframe arrives without it', () => {
    const r = makeDomRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const ifr = makeIfrEl();
    const frag = { querySelectorAll: () => [ifr] };
    const target: any = Object.create(r.win.Node.prototype);
    target.appendChild(frag);
    assert.ok(ifr.removed, 'the fragment was deep-scrubbed before insertion');
    assert.deepEqual(target.__apLog, [frag], 'the insertion itself still happened');
  });

  it('the guard\'s own patches are non-configurable/non-writable (innerHTML accessor, insertAdjacentHTML, appendChild)', () => {
    const r = makeDomRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    for (const [p, n, accessor] of [
      [r.ElementP, 'innerHTML', true],
      [r.ElementP, 'insertAdjacentHTML', false],
      [r.win.Node.prototype, 'appendChild', false],
    ] as any[]) {
      const d = Object.getOwnPropertyDescriptor(p, n);
      assert.ok(d, n + ' patched');
      assert.equal(d!.configurable, false, n + ' non-configurable');
      if (!accessor) assert.equal(d!.writable, false, n + ' non-writable');
    }
    assert.throws(() => { Object.defineProperty(r.ElementP, 'insertAdjacentHTML', { value: function () { /* x */ } }); }, 're-patch must fail');
  });
});

// --- nav-beacon strip + navigation block (U-EXFIL round 3, 2026-11-27) -------
// The verify lane measured (uexfil-guard-REPORT §7) that in-frame NAVIGATION
// attempts — a script-built <a> + untrusted click(), a <meta http-equiv=
// refresh> — fire Chrome's speculative preconnect (a real resolver request
// for the attacker-chosen host) BEFORE the frame CSP refuses the navigation
// itself. The round-3 ruling: the builder drops refresh metas and moves
// href/ping/action/formaction into inert data-vi-* twins on both render
// paths, and the guard neuters the navigation surfaces (capture-phase
// listeners, click/submit no-ops, setAttribute + property setters, string
// sanitizers, MO attribute sweep). Fragment links stay honest where honest
// cards live — the PARSER paths: the builder strip, the element sweep and
// the click listener all leave a hash-only href live (fragment navigation
// touches no network; killing in-page anchors would be the visible
// honest-card change the ruling's premise excludes). Script-created hrefs
// (strings, setAttribute, IDL setters) move even when hash-only — the
// ruling-literal reading, disclosed.

describe('rawHtmlFrameDocument: nav-beacon strip + navigation block (U-EXFIL round 3)', () => {
  it('exposes stripNavBeacons as a function', () => {
    assert.equal(typeof shapes.stripNavBeacons, 'function');
  });

  it('drops every <meta http-equiv=refresh> (any case/quoting/attr order) and keeps honest metas byte-identical', () => {
    const gone = [
      '<meta http-equiv="refresh" content="2">',
      '<META HTTP-EQUIV=REFRESH CONTENT=2>',
      "<meta http-equiv='refresh' content='0; url=http://x.invalid/'>",
      '<meta content=5 http-equiv=" REFRESH ">',
      '<meta http-equiv="Refresh" content="0;url=/x">',
    ];
    for (const c of gone) assert.equal(shapes.stripNavBeacons('a' + c + 'b'), 'ab', 'must drop: ' + c);
    const keep = '<meta charset="utf-8"><meta name="viewport" content="w=device">'
      + '<meta http-equiv="X-UA-Compatible" content="ie=edge"><meta property="og:title" content="t">';
    assert.equal(shapes.stripNavBeacons(keep), keep);
  });

  it('moves href/ping on a+area, action on form, formaction on button+input into data-vi-* twins (any case/quoting), preserving the rest of the tag byte-for-byte', () => {
    const cases: [string, string][] = [
      ['<a href="http://a.invalid/">t</a>', '<a data-vi-href="http://a.invalid/">t</a>'],
      ['<A HREF=http://a.invalid/>t</A>', '<A data-vi-href=http://a.invalid/>t</A>'],
      ['<a href=\'//a.invalid\' class="b">t</a>', '<a data-vi-href=\'//a.invalid\' class="b">t</a>'],
      ['<a ping="http://p.invalid/" href="/x">t</a>', '<a data-vi-ping="http://p.invalid/" data-vi-href="/x">t</a>'],
      ['<area href="http://a.invalid/" alt="x">', '<area data-vi-href="http://a.invalid/" alt="x">'],
      ['<form action="/submit" method="post"><input name="q"></form>', '<form data-vi-action="/submit" method="post"><input name="q"></form>'],
      ['<button formaction="http://b.invalid/">go</button>', '<button data-vi-formaction="http://b.invalid/">go</button>'],
      ['<input type="image" formaction=/x>', '<input type="image" data-vi-formaction=/x>'],
      ['<a href = "http://a.invalid/" >t</a>', '<a data-vi-href = "http://a.invalid/" >t</a>'],
    ];
    for (const [inp, out] of cases) assert.equal(shapes.stripNavBeacons(inp), out, 'must rewrite: ' + inp);
  });

  it('a hash-only href stays a live fragment link (honest-card TOC), everywhere the strip runs', () => {
    assert.equal(shapes.stripNavBeacons('<a href="#sec-2">jump</a>'), '<a href="#sec-2">jump</a>');
    assert.equal(shapes.stripNavBeacons('<a href="#sec" ping="/p">t</a>'), '<a href="#sec" data-vi-ping="/p">t</a>');
    const doc = shapes.rawHtmlFrameDocument('<a href="#toc">up</a>');
    assert.ok(doc.includes('<body><a href="#toc">up</a></body>'), 'the builder keeps the fragment link');
  });

  it('honest html without nav attributes is byte-identical (no-href anchors, entity text, pre-existing twins)', () => {
    const honest = '<p class="w">a &amp; b</p><a class="btn" data-vi-href="/already">no live href</a>'
      + '<div data-x="&lt;a href=&quot;y&quot;&gt;">text</div><form><input name="q"></form><button>go</button>';
    assert.equal(shapes.stripNavBeacons(honest), honest);
  });

  it('the frame document body carries no refresh meta and no live nav attribute, and the route payload strips identically (ONE builder, both paths)', () => {
    const stuffed = '<meta http-equiv="refresh" content="1"><a href="http://a.invalid/">x</a>'
      + '<form action="/s"><button formaction="/b">go</button></form><p>honest</p>';
    const doc = shapes.rawHtmlFrameDocument(stuffed);
    const body = doc.slice(doc.indexOf('<body>') + '<body>'.length, doc.length - '</body></html>'.length);
    assert.ok(!/http-equiv\s*=\s*["']?refresh/i.test(body), 'no refresh meta in the body');
    for (const at of [' href=', ' action=', ' formaction=', ' ping=']) {
      assert.ok(!body.includes(at), 'no live' + at + 'in the body');
    }
    assert.ok(body.includes('<p>honest</p>'), 'the honest content survives');
    assert.ok(body.includes('data-vi-href'), 'the moved twin survives so the label keeps its data');
    const src = shapes.rawHtmlFrameSrc(stuffed);
    assert.ok(typeof src === 'string', 'a small stuffed card still rides the route');
    const decoded = Buffer.from(String(src).slice('/frames/raw?d='.length), 'base64url').toString('utf8');
    assert.equal(decoded, doc, 'route encode and srcdoc fallback share the ONE stripped builder output');
  });

  // A DOM-shaped stub realm for the round-3 navigation pins: the document
  // lives on a DocProto that records listeners, Element prototype with
  // recording setAttribute/setAttributeNS, the five nav element classes with
  // live accessors + methods, and a MutationObserver recorder.
  function makeNavRealm(): any {
    const DocProto: any = {
      createElement(tag: string) { return { tagName: String(tag).toUpperCase() }; },
      createElementNS(_ns: string, tag: string) { return { tagName: String(tag).toUpperCase() }; },
      write() { /* stock stand-in */ },
      writeln() { /* stock stand-in */ },
      open() { return Object.create(DocProto); },
      addEventListener(type: string, fn: any) { (this.handlers ||= []).push([type, fn]); },
      querySelectorAll() { return []; },
    };
    const doc: any = Object.create(DocProto);
    const RTC_NAMES = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate', 'RTCSessionDescription'];
    const proto: any = {};
    for (const n of RTC_NAMES) {
      const live = function () { /* live stand-in */ };
      Object.defineProperty(proto, n, { configurable: true, enumerable: true, get() { return live; }, set() { /* x */ } });
    }
    const win: any = Object.create(proto);
    win.Object = Object;
    win.document = doc;
    const ElementP: any = {
      setAttribute(n: string, v: string) { ((this as any).__sets ||= []).push([n, String(v)]); },
      setAttributeNS(_ns: string, n: string, v: string) { ((this as any).__sets ||= []).push([String(n), String(v)]); },
      insertAdjacentHTML(_pos: string, html: string) { ((this as any).__adj ||= []).push(html); },
    };
    Object.defineProperty(ElementP, 'innerHTML', {
      configurable: true, enumerable: true,
      get() { return (this as any).__html || ''; },
      set(v: string) { (this as any).__html = v; },
    });
    win.Element = { prototype: ElementP };
    win.Node = { prototype: { appendChild(...kids: any[]) { ((this as any).__apLog ||= []).push(...kids); return kids[0]; } } };
    const attrClass = (methods: Record<string, () => void> = {}): any => {
      const P: any = {};
      for (const n of ['href', 'ping', 'action', 'formAction']) {
        Object.defineProperty(P, n, {
          configurable: true, enumerable: true,
          get() { return ((this as any).__own ||= {})[n] || ''; },
          set(v: string) { ((this as any).__own ||= {})[n] = String(v); },
        });
      }
      for (const [m, f] of Object.entries(methods)) P[m] = f;
      return P;
    };
    win.HTMLAnchorElement = { prototype: attrClass({ click() { ((this as any).__clicks ||= []).push(1); } }) };
    win.HTMLAreaElement = { prototype: attrClass({ click() { ((this as any).__clicks ||= []).push(1); } }) };
    win.HTMLFormElement = { prototype: attrClass({ submit() { ((this as any).__subs ||= []).push(1); }, requestSubmit() { ((this as any).__subs ||= []).push(1); } }) };
    win.HTMLButtonElement = { prototype: attrClass() };
    win.HTMLInputElement = { prototype: attrClass() };
    win.HTMLIFrameElement = function () { /* stub class */ };
    Object.defineProperty(win.HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true, enumerable: true, get() { return (this as any).__cw || null; },
    });
    const DOMParserCtor = function DOMParser(this: any) { /* stub class */ };
    DOMParserCtor.prototype.parseFromString = function (s: string, t: string) { return { s, t }; };
    win.DOMParser = DOMParserCtor;
    return {
      win, doc, DocProto, ElementP, EP: ElementP,
      HA: win.HTMLAnchorElement.prototype, HR: win.HTMLAreaElement.prototype,
      HF: win.HTMLFormElement.prototype, HB: win.HTMLButtonElement.prototype,
      HI: win.HTMLInputElement.prototype,
    };
  }

  function navEl(tag: string, attrs: Record<string, string> = {}): any {
    const el: any = { tagName: tag.toUpperCase(), attrs: { ...attrs }, removed: false };
    el.getAttribute = (n: string) => (n in el.attrs ? el.attrs[n] : null);
    el.setAttribute = (n: string, v: string) => { el.attrs[n] = String(v); };
    el.removeAttribute = (n: string) => { delete el.attrs[n]; };
    el.remove = () => { el.removed = true; };
    return el;
  }

  it('capture-phase click/auxclick/submit listeners preventDefault any navigation, a fragment-only anchor click is left alone, and the post-open reset path is closed at its source so the armed set never changes (round 7)', () => {
    const r = makeNavRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    for (const t of ['click', 'auxclick', 'submit']) {
      const hs = (r.doc.handlers as any[]).filter((x) => x[0] === t);
      assert.equal(hs.length, 1, 'one capture ' + t + ' listener');
      const ev: any = { preventDefault: () => { (ev as any).pd = true; } };
      hs[0][1](ev);
      assert.ok(ev.pd, t + ' default is prevented');
    }
    const fh = (r.doc.handlers as any[]).filter((x) => x[0] === 'click')[0][1];
    const frag = navEl('a', { href: '#sec' });
    frag.closest = () => frag; // Chrome: resolves to the fragment anchor itself
    const fev: any = { target: frag, preventDefault: () => { (fev as any).pd = true; } };
    fh(fev);
    assert.ok(!fev.pd, 'a fragment-only anchor click is not prevented');
    assert.throws(() => r.doc.open(), 'open throws — the write-after-load reset path (the old re-arm surface) is removed (round 7)');
    for (const t of ['click', 'auxclick', 'submit', 'load']) assert.ok((r.doc.handlers as any[]).some((x) => x[0] === t), t + ' stays armed on the never-reset frame document');
  });

  it('HTMLAnchorElement/HTMLAreaElement click and HTMLFormElement submit/requestSubmit become frozen no-ops', () => {
    const r = makeNavRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const a: any = Object.create(r.HA); a.click();
    assert.equal(a.__clicks, undefined, 'anchor click() is a no-op');
    const ar: any = Object.create(r.HR); ar.click();
    assert.equal(ar.__clicks, undefined, 'area click() is a no-op');
    const f: any = Object.create(r.HF); f.submit(); f.requestSubmit();
    assert.equal(f.__subs, undefined, 'form submit()/requestSubmit() are no-ops');
    for (const [p, n] of [[r.HA, 'click'], [r.HR, 'click'], [r.HF, 'submit'], [r.HF, 'requestSubmit']] as any[]) {
      const d = Object.getOwnPropertyDescriptor(p, n);
      assert.ok(d && d.configurable === false && d.writable === false, n + ' patch is frozen');
      assert.throws(() => { (p as any)[n] = function () { /* x */ }; }, n + ' overwrite must fail');
    }
  });

  it('setAttribute/setAttributeNS route nav attributes into the inert data-vi-* twin (script paths move even hash-only hrefs); other names fall through; the patch is frozen', () => {
    const r = makeNavRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const a: any = Object.create(r.EP); a.tagName = 'A';
    a.setAttribute('href', 'http://x.invalid/');
    assert.deepEqual(a.__sets, [['data-vi-href', 'http://x.invalid/']], 'href rides the twin');
    a.setAttribute('ping', 'http://p.invalid/');
    assert.deepEqual(a.__sets[1], ['data-vi-ping', 'http://p.invalid/']);
    a.setAttribute('href', '#frag');
    assert.deepEqual(a.__sets[2], ['data-vi-href', '#frag'], 'script-path href moves even hash-only (parser fragments stay live via the builder + sweep + listener)');
    a.setAttribute('data-vi-href', 'direct');
    assert.deepEqual(a.__sets[3], ['data-vi-href', 'direct'], 'twin names fall through');
    a.setAttribute('title', 't');
    assert.deepEqual(a.__sets[4], ['title', 't'], 'unrelated names fall through');
    const f: any = Object.create(r.EP); f.tagName = 'FORM';
    f.setAttribute('action', '/s');
    assert.deepEqual(f.__sets, [['data-vi-action', '/s']]);
    const b: any = Object.create(r.EP); b.tagName = 'INPUT';
    b.setAttribute('formaction', '/x');
    assert.deepEqual(b.__sets, [['data-vi-formaction', '/x']]);
    b.setAttributeNS('ns', 'svg:formaction', '/y');
    assert.deepEqual(b.__sets[1], ['data-vi-formaction', '/y'], 'setAttributeNS colon-prefixed name is routed');
    const d = Object.getOwnPropertyDescriptor(r.EP, 'setAttribute');
    assert.ok(d && d.configurable === false && d.writable === false, 'setAttribute patch frozen');
    assert.throws(() => { (r.EP as any).setAttribute = function () { /* x */ }; }, 'overwrite must fail');
  });

  it('the href/ping/action/formAction property setters store into data-vi-* (script paths move even hash-only hrefs); reads reflect the stored value; the patch is frozen', () => {
    const r = makeNavRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const a: any = Object.create(r.HA); a.tagName = 'A';
    a.setAttribute = function (n: string, v: string) { ((a.attrs ||= {})[n] = String(v)); };
    a.getAttribute = function (n: string) { return (a.attrs && n in a.attrs) ? a.attrs[n] : null; };
    a.href = 'http://x.invalid/';
    assert.equal(a.attrs['data-vi-href'], 'http://x.invalid/', 'href setter stored the twin');
    assert.equal(a.href, 'http://x.invalid/', 'the getter reflects the stored value');
    a.ping = 'http://p.invalid/';
    assert.equal(a.attrs['data-vi-ping'], 'http://p.invalid/');
    a.href = '#frag';
    assert.equal(a.attrs['data-vi-href'], '#frag', 'script-path href moves even hash-only');
    const f: any = Object.create(r.HF); f.tagName = 'FORM';
    f.setAttribute = function (n: string, v: string) { ((f.attrs ||= {})[n] = String(v)); };
    f.action = '/s';
    assert.equal(f.attrs['data-vi-action'], '/s');
    const bi: any = Object.create(r.HI); bi.tagName = 'INPUT';
    bi.setAttribute = function (n: string, v: string) { ((bi.attrs ||= {})[n] = String(v)); };
    bi.formAction = '/x';
    assert.equal(bi.attrs['data-vi-formaction'], '/x', 'formAction stores the lowercase twin');
    const d = Object.getOwnPropertyDescriptor(r.HA, 'href');
    assert.ok(d && d.configurable === false && typeof d.set === 'function', 'href accessor patch is a frozen accessor');
    assert.throws(() => { Object.defineProperty(r.HA, 'href', { value: function () { /* x */ } }); }, 're-define must fail');
  });

  it('the string sanitizers also move nav attributes to data-vi-* and drop refresh metas (innerHTML / insertAdjacentHTML / DOMParser); the write parser-stream path is removed outright — every write throws and nothing reaches the stream (round 7)', () => {
    const r = makeNavRealm();
    const writes: any[] = [];
    r.DocProto.write = function (...a: any[]) { writes.push(a); }; // BEFORE the guard: pv freezes the stock write
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const el: any = Object.create(r.EP);
    el.innerHTML = '<a href="http://x.invalid/">k</a><meta http-equiv="refresh" content="1"><b>t</b>';
    assert.equal(el.__html, '<a data-vi-href="http://x.invalid/">k</a><b>t</b>', 'innerHTML: href moved, refresh meta dropped');
    el.insertAdjacentHTML('beforeend', '<form action="/s" method="post">f</form><a href="#keep">toc</a>');
    assert.equal(el.__adj[0], '<form data-vi-action="/s" method="post">f</form><a data-vi-href="#keep">toc</a>', 'insertAdjacentHTML sanitized; script-injected strings move even hash-only hrefs');
    assert.throws(() => r.doc.write('<area href="/x" alt="a">', '<input type="image" formaction=/y>'), 'write throws (round 7 — the atomic insertion APIs carry the sanitizer contract)');
    assert.equal(writes.length, 0, 'the live stand-in never ran — no write argument reaches the parser stream');
    const dp = new r.win.DOMParser();
    const h = dp.parseFromString('<button formaction="/z">b</button>', 'text/html');
    assert.equal(h.s, '<button data-vi-formaction="/z">b</button>', 'DOMParser html input sanitized');
  });

  it('the MutationObserver sweep scrubs nav attributes off materialized nav elements and removes refresh metas; attributeFilter covers the nav attributes', () => {
    const r = makeNavRealm();
    const made: any[] = [];
    r.win.MutationObserver = function (this: any, cb: any) { this.cb = cb; made.push(this); };
    (r.win.MutationObserver as any).prototype.observe = function (this: any, _t: any, o: any) { (this.observed ||= []).push(o); };
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    assert.equal(made.length, 1, 'one MO armed on the document');
    const af = made[0].observed[0].attributeFilter;
    for (const n of ['href', 'rel', 'action', 'formaction', 'ping']) assert.ok(af.includes(n), 'attributeFilter covers ' + n);
    const a = navEl('a', { href: 'http://x.invalid/' });
    const ar = navEl('area', { ping: '/p' });
    const me = navEl('meta', { 'http-equiv': 'REFRESH', content: '2' });
    const keep = navEl('a', { href: '#toc' });
    r.doc.querySelectorAll = () => [a, ar, me, keep];
    made[0].cb([{ target: r.doc }]);
    assert.deepEqual(a.attrs, { 'data-vi-href': 'http://x.invalid/' }, 'anchor href moved');
    assert.deepEqual(ar.attrs, { 'data-vi-ping': '/p' }, 'area ping moved');
    assert.ok(me.removed, 'refresh meta removed');
    assert.deepEqual(keep.attrs, { href: '#toc' }, 'hash-only href untouched');
  });
});

// --- server-side guard injection (U-EXFIL ROUND 4, 2026-11-27 ruling 10:57) --
// The guard head (~7.4 KB) rode the base64url budget of EVERY frame document,
// collapsing the honest-card route boundary to ~1242 raw chars. Round 4 moves
// it out of `d`: rawHtmlFrameDocument builds the guard-FREE route payload (the
// server injects the guard head when it serves — see frame-route.test.ts), and
// the client srcdoc fallback keeps the guard inline via rawHtmlFrameSrcdoc.
// ONE guard text, TWO pinned copies: this file's RAW_FRAME_GUARD (srcdoc path)
// and public/frame-guard.js (the canonical file the server reads at startup) —
// the twin pin below fails the moment they drift.

describe('rawHtmlFrameSrcdoc + the guard twin (U-EXFIL round 4: guard out of d)', () => {
  it('exposes rawHtmlFrameSrcdoc as a function', () => {
    assert.equal(typeof shapes.rawHtmlFrameSrcdoc, 'function');
  });

  it('the srcdoc document is the route payload with the guard script injected exactly after the CSP meta — byte-identical otherwise', () => {
    for (const html of ['<p>x</p>', '<div class="c"><h3>T</h3><p>25m</p></div>', '<p>π · ✓</p>']) {
      const route = shapes.rawHtmlFrameDocument(html);
      const sd = shapes.rawHtmlFrameSrcdoc(html);
      const at = route.indexOf('<style>');
      assert.ok(at > 0, 'the route document has a style head element');
      assert.equal(sd, route.slice(0, at) + '<script>' + shapes.RAW_FRAME_GUARD + '</' + 'script>' + route.slice(at),
        'srcdoc = route + guard head, byte-exact');
      assert.ok(sd.startsWith('<!doctype html><html><head><meta charset="utf-8">'));
    }
  });

  it('both paths strip identically: the srcdoc body equals the route body byte-for-byte', () => {
    const dirty = '<iframe srcdoc="<p>x</p>"></iframe><link rel="dns-prefetch" href="//a.invalid">'
      + '<meta http-equiv="refresh" content="2;url=//b.invalid/"><a href="//c.invalid/">x</a><p id="p">keep</p>';
    const routeBody = shapes.rawHtmlFrameDocument(dirty).slice(shapes.rawHtmlFrameDocument(dirty).indexOf('<body>') + 6, -'</body></html>'.length);
    const sdBody = shapes.rawHtmlFrameSrcdoc(dirty).slice(shapes.rawHtmlFrameSrcdoc(dirty).indexOf('<body>') + 6, -'</body></html>'.length);
    assert.equal(sdBody, routeBody);
    assert.ok(!routeBody.includes('<iframe'), 'strips still run on the route payload');
    assert.ok(routeBody.includes('<p id="p">keep</p>'), 'honest content survives');
  });

  it('the twin pin: RAW_FRAME_GUARD is byte-identical to public/frame-guard.js — the file the server injects', () => {
    const file = readFileSync(join(PKG_ROOT, 'public', 'frame-guard.js'), 'utf8');
    assert.equal(typeof shapes.RAW_FRAME_GUARD, 'string');
    assert.equal(shapes.RAW_FRAME_GUARD, file,
      'the client guard copy drifted from public/frame-guard.js — the served route document would guard differently than the srcdoc fallback');
    assert.ok(file.includes('RTCPeerConnection'), 'the canonical file is the guard, not an empty stub');
  });

  it('the encoded route payload carries no guard text: the d budget no longer pays for the guard', () => {
    const src = shapes.rawHtmlFrameSrc('<p>x</p>') as string;
    const doc = Buffer.from(src.slice('/frames/raw?d='.length), 'base64url').toString('utf8');
    assert.equal(doc.includes(shapes.RAW_FRAME_GUARD), false, 'd must not carry the guard text');
    assert.equal(doc.includes('RTCPeerConnection'), false, 'd must not carry any guard marker');
  });
});

// --- round-5 setter layer (U-EXFIL 2026-11-27 ruling 06:50Z) -------------
// The round-4 verify measured the two open resolver-beacon channels: a link
// whose rel/href complete AFTER insertion (attribute completion fires the
// resolver synchronously, before the MutationObserver microtask) and a meta
// that becomes refresh via post-insertion attribute writes. The fix is
// SYNCHRONOUS, at the setter layer: link/meta IDL accessors, relList token
// writes, toggleAttribute / setNamedItem / Attr.value / setAttributeNode, and
// the string sanitizers learning to drop prefetch-family link tags. The pins
// below run the guard against a link/meta-shaped stub realm (same discipline
// as the round-3 nav pins).

describe('raw-html frame guard round-5: post-insertion link/meta attribute beacons', () => {
  const PFR = /dns-prefetch|preconnect|prefetch|prerender|preload/i;

  class DTL {
    value = '';
    contains(t: string) { return (' ' + this.value + ' ').includes(' ' + t + ' '); }
    add(...ts: string[]) { for (const t of ts) if (!this.contains(t)) this.value = this.value ? this.value + ' ' + t : t; }
    replace(o: string, n: string) { if (this.contains(o)) this.value = this.value.split(' ').map((x) => (x === o ? n : x)).join(' '); }
    toggle(t: string, force?: boolean) {
      if (force === false) { this.value = this.value.split(' ').filter((x) => x !== t).join(' ').trim(); return false; }
      if (this.contains(t)) { this.value = this.value.split(' ').filter((x) => x !== t).join(' ').trim(); return false; }
      this.add(t); return true;
    }
  }

  function makeAttrRealm(): any {
    class NamedNodeMapStub {
      element: any;
      items: Record<string, any> = {};
      constructor(el: any) { this.element = el; }
      setNamedItem(a: any) { const old = this.items[a.name] || null; this.items[a.name] = a; a.owner = this.element; return old; }
      setNamedItemNS(a: any) { return this.setNamedItem(a); }
      getNamedItem(n: string) { return this.items[n] || null; }
    }
    class AttrStub {
      name: string; owner: any = null; private v: string;
      constructor(name: string, value?: string) { this.name = name; this.v = value || ''; }
      get value() { return this.v; }
      set value(x: string) { this.v = String(x); }
      get ownerElement() { return this.owner; }
    }
    const DocProto: any = {
      createElement(tag: string) { return Object.create(EP, { tagName: { value: String(tag).toUpperCase() } }); },
      createElementNS(_ns: string, tag: string) { return Object.create(EP, { tagName: { value: String(tag).toUpperCase() } }); },
      createAttribute(name: string) { return new AttrStub(name); },
      write() { /* stock stand-in */ },
      writeln() { /* stock stand-in */ },
      open() { return Object.create(DocProto); },
      addEventListener(type: string, fn: any) { (this.handlers ||= []).push([type, fn]); },
      querySelectorAll() { return []; },
    };
    const EP: any = {
      setAttribute(n: string, v: string) { (this.__sets ||= []).push([n, String(v)]); (this.__attrs ||= {})[n] = String(v); },
      setAttributeNS(_ns: string, n: string, v: string) { (this.__sets ||= []).push([String(n), String(v)]); (this.__attrs ||= {})[String(n)] = String(v); },
      setAttributeNode(a: any) { const old = (this.__attrs ||= {})[a.name] || null; (this.__attrs)[a.name] = a; (this.__sets ||= []).push(['@node:' + a.name, String(a.value)]); return old; },
      setAttributeNodeNS(a: any) { return this.setAttributeNode(a); },
      toggleAttribute(n: string, force?: boolean) {
        if (force === false) { delete (this.__attrs ||= {})[n]; return false; }
        if (!(n in (this.__attrs ||= {}))) { this.__attrs[n] = ''; (this.__sets ||= []).push([n, '']); return true; }
        return true;
      },
      getAttribute(n: string) { return (this.__attrs && n in this.__attrs) ? this.__attrs[n] : null; },
      removeAttribute(n: string) { if (this.__attrs) delete this.__attrs[n]; },
      get attributes() { return (this.__attrsMap ||= new NamedNodeMapStub(this)); },
      insertAdjacentHTML(_pos: string, html: string) { (this.__adj ||= []).push(html); },
    };
    Object.defineProperty(EP, 'innerHTML', {
      configurable: true, enumerable: true,
      get() { return (this as any).__html || ''; },
      set(v: string) { (this as any).__html = v; },
    });
    const idl = (P: any, names: string[]) => {
      for (const n of names) {
        Object.defineProperty(P, n, {
          configurable: true, enumerable: true,
          get() { return ((this as any).__own ||= {})[n] || ''; },
          set(v: string) { ((this as any).__own ||= {})[n] = String(v); (this.__attrs ||= {})[n] = String(v); },
        });
      }
      return P;
    };
    const HL: any = idl(Object.create(EP), ['rel', 'href', 'as']);
    Object.defineProperty(HL, 'relList', {
      configurable: true, enumerable: true,
      get() { return ((this as any).__own ||= {}).relListStub ||= new DTL(); },
    });
    const HM: any = idl(Object.create(EP), ['httpEquiv', 'content']);
    const doc: any = Object.create(DocProto);
    const win: any = Object.create({});
    win.Object = Object; win.Proxy = Proxy; win.WeakMap = WeakMap;
    win.document = doc;
    win.Element = { prototype: EP };
    win.Node = { prototype: { appendChild(...kids: any[]) { ((this as any).__apLog ||= []).push(...kids); return kids[0]; } } };
    win.HTMLLinkElement = { prototype: HL };
    win.HTMLMetaElement = { prototype: HM };
    win.NamedNodeMap = { prototype: NamedNodeMapStub.prototype };
    win.Attr = { prototype: AttrStub.prototype };
    win.MutationObserver = function (this: any, cb: any) { this.cb = cb; };
    (win.MutationObserver as any).prototype.observe = function (this: any, _t: any, o: any) { (this.observed ||= []).push(o); };
    return { win, doc, EP, HL, HM, DTL, AttrStub, NamedNodeMapStub };
  }

  function mkEl(P: any, tag: string, attrs: Record<string, string> = {}): any {
    const el: any = Object.create(P);
    el.tagName = tag.toUpperCase();
    el.__attrs = { ...attrs };
    el.removed = false;
    el.remove = () => { el.removed = true; el.__attrs = {}; };
    return el;
  }

  function arm(r: ReturnType<typeof makeAttrRealm>) {
    // eslint-disable-next-line no-new-func
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
  }

  it('HTMLLinkElement rel/href/as setters gate the prefetch family into the inert twin; honest rel falls through; the patch is frozen', () => {
    const r = makeAttrRealm(); arm(r);
    const l = mkEl(r.HL, 'LINK');
    l.rel = 'dns-prefetch';
    assert.deepEqual(l.__sets, [['data-vi-rel', 'dns-prefetch']], 'prefetch rel rides the twin, the live rel attribute is never written');
    assert.equal(l.__attrs?.['rel'], undefined, 'no live rel attribute');
    l.rel = 'stylesheet';
    assert.equal(l.__own.rel, 'stylesheet', 'honest rel falls through to the real setter (own slot)');
    assert.equal(l.__attrs['rel'], 'stylesheet', 'honest rel lands as the live attribute');
    const pre = mkEl(r.HL, 'LINK', { rel: 'preconnect' }); // belt layer: a live prefetch rel the sweep missed
    pre.href = 'https://x.invalid/';
    assert.deepEqual(pre.__sets[0], ['data-vi-href', 'https://x.invalid/'], 'href on a prefetch-rel link rides the twin');
    pre.as = 'font';
    assert.deepEqual(pre.__sets[1], ['data-vi-as', 'font'], 'as on a prefetch-rel link rides the twin too');
    assert.equal(pre.__attrs['as'], undefined, 'no live as attribute');
    assert.ok(!PFR.test(l.getAttribute('rel') || ''), 'the live rel can never carry a prefetch token');
    const d = Object.getOwnPropertyDescriptor(r.HL, 'rel');
    assert.ok(d && d.configurable === false && typeof d.set === 'function', 'rel accessor patch is a frozen accessor');
    assert.throws(() => { Object.defineProperty(r.HL, 'rel', { value: function () { /* x */ } }); }, 're-define must fail');
  });

  it('relList token writes cannot introduce a prefetch-family token; honest tokens pass; the wrapper is cached and the patch frozen', () => {
    const r = makeAttrRealm(); arm(r);
    const l = mkEl(r.HL, 'LINK');
    l.relList.add('dns-prefetch');
    assert.equal(l.relList.value, '', 'add(dns-prefetch) refused');
    l.relList.add('noopener');
    assert.equal(l.relList.value, 'noopener', 'honest add passes');
    assert.equal(l.relList.toggle('preconnect'), false, 'toggle(preconnect) refused');
    assert.equal(l.relList.toggle('author'), true, 'honest toggle passes');
    assert.ok(l.relList.contains('author'));
    l.relList.value = 'preconnect';
    assert.ok(!PFR.test(l.relList.value), 'value= refused');
    l.relList.replace('noopener', 'preload');
    assert.ok(!PFR.test(l.relList.value), 'replace into a prefetch token refused');
    l.relList.replace('author', 'noopener');
    assert.ok(l.relList.contains('noopener') && !l.relList.contains('author'), 'honest replace passes');
    assert.ok(l.relList === l.relList, 'the wrapper is cached per link');
    const d = Object.getOwnPropertyDescriptor(r.HL, 'relList');
    assert.ok(d && d.configurable === false && typeof d.get === 'function' && !d.set, 'relList patch is a frozen getter');
  });

  it('HTMLMetaElement httpEquiv/content setters: a meta can never become refresh; honest content falls through; frozen', () => {
    const r = makeAttrRealm(); arm(r);
    const m = mkEl(r.HM, 'META');
    m.httpEquiv = 'refresh';
    assert.deepEqual(m.__sets, [['data-vi-http-equiv', 'refresh']], 'httpEquiv=refresh rides the twin');
    assert.equal(m.__attrs?.['http-equiv'], undefined, 'no live http-equiv attribute');
    m.setAttribute('http-equiv', 'REFRESH');
    assert.deepEqual(m.__sets[1], ['data-vi-http-equiv', 'REFRESH'], 'setAttribute path is case-insensitive');
    m.setAttribute('http-equiv', 'content-type');
    assert.deepEqual(m.__sets[2], ['http-equiv', 'content-type'], 'honest http-equiv falls through');
    const r2 = mkEl(r.HM, 'META', { 'http-equiv': 'refresh' }); // belt: a live refresh meta the sweep missed
    r2.content = '0;url=https://x.invalid/';
    assert.deepEqual(r2.__sets, [['data-vi-content', '0;url=https://x.invalid/']], 'content on a refresh meta rides the twin');
    const vp = mkEl(r.HM, 'META', { name: 'viewport' });
    vp.content = 'width=device-width, initial-scale=1';
    assert.equal(vp.__own.content, 'width=device-width, initial-scale=1', 'honest viewport content falls through to the real setter');
    assert.equal(vp.__attrs['content'], 'width=device-width, initial-scale=1', 'honest viewport content lands live');
    const d = Object.getOwnPropertyDescriptor(r.HM, 'httpEquiv');
    assert.ok(d && d.configurable === false && typeof d.set === 'function', 'httpEquiv patch is a frozen accessor');
  });

  it('setAttribute/setAttributeNS gate the link/meta names into the inert twin; anchor nav behavior is unchanged; other names fall through', () => {
    const r = makeAttrRealm(); arm(r);
    const l = mkEl(r.HL, 'LINK');
    l.setAttribute('rel', 'preconnect');
    assert.deepEqual(l.__sets, [['data-vi-rel', 'preconnect']], 'link rel rides the twin');
    l.setAttribute('rel', 'stylesheet');
    assert.deepEqual(l.__sets[1], ['rel', 'stylesheet'], 'honest link rel falls through');
    l.setAttribute('href', 'https://x.invalid/');
    assert.deepEqual(l.__sets[2], ['href', 'https://x.invalid/'], 'href on a clean-rel link falls through (no pair can complete)');
    const ns = mkEl(r.HL, 'LINK');
    ns.setAttributeNS('ns', 'svg:rel', 'preload');
    assert.deepEqual(ns.__sets, [['data-vi-rel', 'preload']], 'setAttributeNS colon-prefixed rel is routed');
    const a = mkEl(r.EP, 'A');
    a.setAttribute('href', 'https://y.invalid/');
    assert.deepEqual(a.__sets, [['data-vi-href', 'https://y.invalid/']], 'round-3 anchor behavior unchanged');
    a.setAttribute('title', 't');
    assert.deepEqual(a.__sets[1], ['title', 't'], 'unrelated names fall through');
    const m = mkEl(r.HM, 'META');
    m.setAttribute('http-equiv', 'refresh');
    assert.deepEqual(m.__sets, [['data-vi-http-equiv', 'refresh']], 'meta http-equiv rides the twin');
    m.setAttribute('content', 'x');
    assert.deepEqual(m.__sets[1], ['content', 'x'], 'content on a non-refresh meta falls through');
    const d = Object.getOwnPropertyDescriptor(r.EP, 'setAttribute');
    assert.ok(d && d.configurable === false && d.writable === false, 'setAttribute patch frozen');
  });

  it('toggleAttribute, attributes.setNamedItem, setAttributeNode and Attr.value gate the same names; removals and honest adds pass', () => {
    const r = makeAttrRealm(); arm(r);
    const pre = mkEl(r.HL, 'LINK', { rel: 'preconnect' });
    assert.equal(pre.toggleAttribute('href'), false, 'toggleAttribute(href) on a prefetch-rel link refused');
    assert.equal(pre.__attrs['href'], undefined, 'no href added');
    const clean = mkEl(r.HL, 'LINK');
    assert.equal(clean.toggleAttribute('rel'), true, 'toggleAttribute(rel) on a clean link adds the empty (harmless) attribute');
    const l = mkEl(r.HL, 'LINK');
    const at = new r.AttrStub('rel', 'preconnect');
    assert.equal(l.attributes.setNamedItem(at), null, 'setNamedItem with a prefetch rel refused');
    assert.equal(l.attributes.getNamedItem('rel'), null, 'the attr never attached');
    const ok = new r.AttrStub('rel', 'stylesheet');
    l.attributes.setNamedItem(ok);
    assert.equal(l.attributes.getNamedItem('rel'), ok, 'honest setNamedItem attaches');
    const m = mkEl(r.HM, 'META');
    const rm = new r.AttrStub('http-equiv', 'refresh');
    assert.equal(m.attributes.setNamedItem(rm), null, 'setNamedItem refresh meta refused');
    const det = new r.AttrStub('rel'); // detached: the blanket name check refuses the write
    det.value = 'dns-prefetch';
    assert.equal(det.value, '', 'Attr.value write of a prefetch rel on a detached attr refused');
    const okAt = new r.AttrStub('rel');
    okAt.owner = l;
    okAt.value = 'preconnect';
    assert.deepEqual(l.__sets, [['data-vi-rel', 'preconnect']], 'attached Attr.value write routes into the owner twin');
    const node = new r.AttrStub('rel', 'preconnect');
    assert.equal(m.setAttributeNode(node), null, 'setAttributeNode with a prefetch rel refused');
    assert.equal(m.__attrs?.['rel'], undefined, 'no attribute attached');
  });

  it('the MutationObserver attributeFilter now covers http-equiv and content; the sweep still kills a refresh meta and a prefetch link', () => {
    const arm2 = makeAttrRealm();
    const mos: any[] = [];
    arm2.win.MutationObserver = function (this: any, cb: any) { this.cb = cb; mos.push(this); };
    (arm2.win.MutationObserver as any).prototype.observe = function (this: any, _t: any, o: any) { (this.observed ||= []).push(o); };
    arm(arm2);
    assert.equal(mos.length, 1, 'one MO armed on the document');
    const af = mos[0].observed[0].attributeFilter;
    for (const n of ['href', 'rel', 'action', 'formaction', 'ping', 'http-equiv', 'content']) {
      assert.ok(af.includes(n), 'attributeFilter covers ' + n);
    }
    const me = mkEl(arm2.EP, 'META', { 'http-equiv': 'refresh', content: '2' });
    const lk = mkEl(arm2.EP, 'LINK', { rel: 'dns-prefetch', href: '//x.invalid/' });
    arm2.doc.querySelectorAll = () => [me, lk];
    mos[0].cb([{ target: arm2.doc }]);
    assert.ok(me.removed || !('http-equiv' in (me.__attrs || {})), 'refresh meta swept (removed)');
    assert.ok(!('href' in (lk.__attrs || {})) && !('rel' in (lk.__attrs || {})), 'prefetch link swept: href and rel removed');
  });

  it('the string sanitizers drop prefetch-family link tags; stylesheet links and honest html ride byte-identical', () => {
    const r = makeAttrRealm(); arm(r);
    const el: any = Object.create(r.EP);
    el.innerHTML = '<link rel="dns-prefetch" href="//x.invalid/"><link rel=preconnect href="//y.invalid/">'
      + '<link rel="stylesheet" href="/a.css"><link rel="PRELOAD" as="font" href="/f.woff2"><p>t</p>';
    const out: string = el.__html;
    assert.ok(!PFR.test(out), 'no prefetch-family rel survives the sanitizer');
    assert.ok(out.includes('<link rel="stylesheet" href="/a.css">'), 'the stylesheet link survives byte-identical');
    assert.ok(out.includes('<p>t</p>'), 'honest content survives');
    el.insertAdjacentHTML('beforeend', '<link rel="preconnect" href="//z.invalid/"><b>k</b>');
    assert.equal(el.__adj[0], '<b>k</b>', 'insertAdjacentHTML drops the prefetch link');
  });
});


describe('rawHtmlFrameSrc (the /frames/raw route payload)', () => {
  const D_PREFIX = '/frames/raw?d=';

  it('builds a route src whose d decodes back to the full frame document', () => {
    const src = shapes.rawHtmlFrameSrc('<p class="price">Hi</p>');
    assert.ok(typeof src === 'string' && src.startsWith(D_PREFIX));
    const encoded = src.slice(D_PREFIX.length);
    assert.ok(/^[A-Za-z0-9_-]+$/.test(encoded), 'd must be URL-safe base64url, unpadded');
    const doc = Buffer.from(encoded, 'base64url').toString('utf8');
    assert.equal(doc, shapes.rawHtmlFrameDocument('<p class="price">Hi</p>'),
      'the payload is the frame document verbatim');
    assert.ok(doc.includes('<p class="price">Hi</p>'));
  });

  it('encodes utf8 safely — non-ascii round-trips', () => {
    const src = shapes.rawHtmlFrameSrc('<p>π · ✓</p>');
    const doc = Buffer.from(String(src).slice(D_PREFIX.length), 'base64url').toString('utf8');
    assert.ok(doc.includes('<p>π · ✓</p>'));
  });

  it('returns null over the encoded budget — the inert srcdoc fallback takes over', () => {
    assert.equal(shapes.rawHtmlFrameSrc('a'.repeat(20000)), null);
    // 8000 → 6000 → 5000 (U-EXFIL ⚑U-DEC-1 round 1) → 3000 (round 2) → 800
    // (round 3) → back to 3000 (round 4): rounds 1–3 grew the guard head
    // riding EVERY frame document's 12000 encoded-char budget (base64url
    // expands every guard byte), collapsing the measured body boundary
    // 8658 → 5646 → 3935 → ~1242. Round 4 moves the guard OUT of `d`
    // (server-side injection — frame-route.ts injectFrameGuard), so the
    // payload pays for the head shapes only again; the measured boundary
    // returns to ~BASE and the in-budget probe re-pins to the round-2 value.
    // The over-budget leg above is untouched and RAW_ROUTE_MAX_ENCODED itself
    // is unchanged (its TWIN pin in src/frame-route.ts still matches).
    assert.ok(shapes.rawHtmlFrameSrc('a'.repeat(3000)),
      'a clearly-in-budget document must still take the route');
    assert.ok(shapes.RAW_ROUTE_MAX_ENCODED > 0);
  });
});

describe('raw-html tier accounting and lead stripping', () => {
  it('one frame counts as its fixed line estimate and does NOT tier alone', () => {
    assert.equal(shapes.RAW_HTML_ESTIMATE_LINES, 12);
    assert.equal(shapes.estimateAnswerLines(':::raw-html\n<p>x</p>\n:::'), 12);
    assert.deepEqual(shapes.answerTier(':::raw-html\n<p>x</p>\n:::'), { tiered: false, lead: '', words: 0 });
  });

  it('two frames tier', () => {
    assert.ok(shapes.answerTier(RAW_HTML_TWICE).tiered);
  });

  it('stripAnswerMarkers drops a raw-html fence whole — the lead never carries frame html', () => {
    assert.equal(shapes.stripAnswerMarkers('Before\n:::raw-html\n<p>Big</p>\n:::\nafter'), 'Before after');
    assert.equal(shapes.stripAnswerMarkers(RAW_HTML_UNTERMINATED), 'lead');
    assert.equal(shapes.stripAnswerMarkers('only\n:::raw-html\n<b>x</b>\n:::'), 'only');
  });
});

describe('renderRawHtmlBlock (app.js) builds the sandboxed frame element', () => {
  // The app page has no DOM harness in this suite (no jsdom dependency), so
  // this executes the REAL function source, sliced out of public/app.js,
  // against a minimal createElement/setAttribute recorder — the same
  // setAttribute contract app.js's h() helper implements. The ticket request
  // is a stub (the real cache is covered by frame-ticket-client.test.ts).
  async function buildFrames(html: string, ticketOrNull: string | null): Promise<{
    made: any[]; nodes: any[]; seen: string[]; atCall: Array<{ src: unknown; srcdoc: unknown }>;
  }> {
    const appSrc = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    const start = appSrc.indexOf('function renderRawHtmlBlock');
    assert.ok(start !== -1, 'renderRawHtmlBlock not found in public/app.js');
    const end = appSrc.indexOf('\n}', start);
    assert.ok(end !== -1, 'renderRawHtmlBlock closing brace not found');
    const slice = appSrc.slice(start, end + 2);
    assert.ok(slice.includes('sandbox'), 'slice extraction grabbed the wrong region');
    assert.ok(slice.includes('rawHtmlFrameSrc'), 'slice must cover the route-src branch');
    const made: any[] = [];
    // A FRESH recorder per element — the fallback path pushes two nodes, and
    // a shared recorder would let the second h() call overwrite the first's
    // recorded attrs (both entries would read as the last element).
    const makeRecorder = () => ({
      attrs: {} as Record<string, string>,
      className: '',
      children: [] as any[],
      replacedWith: null as any[] | null,
      setAttribute(k: string, v: string) { this.attrs[k] = String(v); },
      getAttribute(k: string) { return k in this.attrs ? this.attrs[k] : null; },
      replaceWith(...n: any[]) { this.replacedWith = n; },
    });
    const h = (_tag: string, attrs: Record<string, any>, ...children: any[]) => {
      const el: any = makeRecorder();
      for (const [k, v] of Object.entries(attrs || {})) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v as string;
        else el.setAttribute(k, v as string);
      }
      el.children = children;
      made.push(el);
      return el;
    };
    const seen: string[] = [];
    const atCall: Array<{ src: unknown; srcdoc: unknown }> = [];
    const stub = (d: string) => {
      seen.push(d);
      // RECHECK-16: the frame is already pushed when the ticket is requested.
      atCall.push({ src: made[0]?.attrs['src'], srcdoc: made[0]?.attrs['srcdoc'] });
      return Promise.resolve(ticketOrNull);
    };
    const fn = new Function('h', 'document', 'rawHtmlFrameDocument', 'rawHtmlFrameSrc', 'rawHtmlFrameSrcdoc', 'requestFrameTicket',
      slice + '\n; return renderRawHtmlBlock;');
    const render = fn(h, { createElement: () => makeRecorder() }, shapes.rawHtmlFrameDocument,
      shapes.rawHtmlFrameSrc, shapes.rawHtmlFrameSrcdoc, stub);
    const nodes: any[] = [];
    render({ html }, nodes, 0);
    assert.ok(made.length >= 1, 'renderRawHtmlBlock must push at least the frame');
    await new Promise((r) => setTimeout(r, 0));
    return { made, nodes, seen, atCall };
  }

  it('RH1: in-budget html mounts at once — sandbox=allow-scripts WITHOUT allow-same-origin, eager, size, title, NO src/srcdoc before the fill', async () => {
    const html = '<p class="price">Hi</p>';
    const { made, nodes, seen, atCall } = await buildFrames(html, null);
    assert.equal(nodes.length, 1, 'the in-budget path pushes exactly one node, the frame');
    const el = made[0];
    assert.equal(el.attrs['sandbox'], 'allow-scripts');
    assert.ok(!el.attrs['sandbox'].includes('allow-same-origin'), 'the frame must stay origin-less');
    assert.equal(el.attrs['loading'], 'eager');
    assert.equal(el.attrs['width'], '100%');
    assert.equal(el.attrs['height'], '260');
    assert.ok(el.attrs['title'] && el.attrs['title'].length > 0);
    assert.equal(seen.length, 1, 'exactly one ticket request');
    assert.equal(seen[0], shapes.rawHtmlFrameSrc(html).slice('/frames/raw?d='.length));
    assert.equal(atCall[0].src, undefined, 'no src when the ticket is requested');
    assert.equal(atCall[0].srcdoc, undefined, 'no srcdoc when the ticket is requested');
  });

  it('RH2: after the ticket resolves, src is the route address plus &ft=, never a token', async () => {
    const html = '<p class="price">Hi</p>';
    const { made } = await buildFrames(html, 'ft1~x');
    assert.equal(made.length, 1, 'the live path pushes exactly the frame');
    const el = made[0];
    assert.equal(el.attrs['src'], shapes.rawHtmlFrameSrc(html) + '&ft=ft1~x');
    assert.ok(!/token/.test(el.attrs['src']), 'no token in the address');
    assert.equal(el.attrs['srcdoc'], undefined, 'the live path must not carry a srcdoc');
  });

  it('RH3: no ticket — the frame is replaced by the plain-language notice + the inert srcdoc copy (guard kept inline)', async () => {
    const { made } = await buildFrames('<p>Hi</p>', null);
    const live = made[0];
    assert.equal(live.attrs['src'], undefined, 'with no ticket the live frame is never given an address');
    assert.ok(Array.isArray(live.replacedWith) && live.replacedWith.length === 2, 'frame replaced by two nodes');
    const [note, el] = live.replacedWith;
    assert.equal(note.className, 'answer');
    assert.ok(/could not load live/.test(note.children.join(' ')), 'notice: ' + note.children.join(' '));
    assert.equal(el.attrs['sandbox'], 'allow-scripts');
    assert.equal(el.attrs['src'], undefined, 'the static copy must not point at the route');
    assert.ok(el.attrs['srcdoc'].includes("default-src 'none'"), 'meta CSP stays in the fallback document');
    assert.equal(el.attrs['srcdoc'], shapes.rawHtmlFrameSrcdoc('<p>Hi</p>'),
      'the fallback document is the guard-carrying srcdoc builder output (round 4: the client srcdoc keeps the guard inline)');
    assert.ok(el.attrs['srcdoc'].includes(shapes.RAW_FRAME_GUARD), 'the fallback carries the guard text');
  });

  it('RH4: falls back over budget: plain-language notice + the inert srcdoc render, no ticket asked', async () => {
    const { made, seen } = await buildFrames('a'.repeat(20000), 'ft1~x');
    assert.equal(made.length, 2, 'the fallback pushes the notice + the frame');
    assert.equal(seen.length, 0, 'the ticket stub was never called');
    const [note, el] = made;
    assert.equal(el.className, 'answer-raw-frame');
    assert.equal(el.attrs['sandbox'], 'allow-scripts');
    assert.ok(!el.attrs['sandbox'].includes('allow-same-origin'));
    assert.equal(el.attrs['src'], undefined, 'the fallback must not point at the route');
    const srcdoc = el.attrs['srcdoc'];
    assert.ok(srcdoc.startsWith('<!doctype html>'));
    assert.ok(srcdoc.includes("default-src 'none'"));
    assert.ok(srcdoc.includes('a'.repeat(50)), 'model html rides verbatim in the srcdoc');
    assert.equal(srcdoc, shapes.rawHtmlFrameSrcdoc('a'.repeat(20000)),
      'the over-budget fallback is the guard-carrying srcdoc builder output (round 4)');
    assert.ok(srcdoc.includes(shapes.RAW_FRAME_GUARD), 'the fallback carries the guard text');
    assert.equal(note.className, 'answer');
    const noticeText = note.children.join(' ');
    assert.ok(/too large/.test(noticeText) && /static copy/.test(noticeText), 'the notice is plain language: ' + noticeText);
  });

  it('the registry routes raw-html to its component next to code', () => {
    const appSrc = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    assert.ok(/'raw-html':\s*renderRawHtmlBlock/.test(appSrc), 'ANSWER_COMPONENTS must carry raw-html');
    assert.ok(/block\.kind === 'code' \|\| block\.kind === 'raw-html'/.test(appSrc),
      'renderBlocks must dispatch raw-html at block level');
  });
});

describe('splitAnswerBlocks: :::img markers (2026-10-30, inline attachment images)', () => {
  it('parses :::img with name to attach-image block between text paragraphs', () => {
    const blocks = shapes.splitAnswerBlocks('Before\n:::img result-wakefit.jpg\nAfter');
    assert.equal(blocks.length, 3);
    assert.deepEqual(blocks[0], { kind: 'text', text: 'Before' });
    assert.deepEqual(blocks[1], { kind: 'attach-image', name: 'result-wakefit.jpg' });
    assert.deepEqual(blocks[2], { kind: 'text', text: 'After' });
  });

  it('bare :::img with no name stays text', () => {
    const blocks = shapes.splitAnswerBlocks('Before\n:::img\nAfter');
    assert.equal(blocks.length, 1);
    assert.deepEqual(blocks[0], { kind: 'text', text: 'Before\n:::img\nAfter' });
  });

  it(':::img with only whitespace after stays text', () => {
    const blocks = shapes.splitAnswerBlocks('Before\n:::img   \nAfter');
    assert.equal(blocks.length, 1);
    assert.deepEqual(blocks[0], { kind: 'text', text: 'Before\n:::img   \nAfter' });
  });
});

describe('stripAnswerMarkers: :::img strip', () => {
  it('removes :::img marker lines from lead and estimation', () => {
    assert.equal(shapes.stripAnswerMarkers('Before\n:::img photo.jpg\nAfter'), 'Before After');
    assert.equal(shapes.stripAnswerMarkers(':::img photo.jpg\nOnly this'), 'Only this');
    assert.equal(shapes.stripAnswerMarkers('Start\n:::img a.jpg\n:::img b.jpg\nEnd'), 'Start End');
  });
});

describe('estimateAnswerLines: attach-image block', () => {
  it('returns a number (not NaN) for a summary containing only an attach-image marker', () => {
    const lines = shapes.estimateAnswerLines(':::img photo.jpg');
    assert.equal(typeof lines, 'number');
    assert.ok(!isNaN(lines), 'must not be NaN');
  });

  it('counts 4 lines for an attach-image block', () => {
    assert.equal(shapes.estimateAnswerLines(':::img photo.jpg'), 4);
  });

  it('adds 4 lines alongside other blocks', () => {
    assert.equal(shapes.estimateAnswerLines('Text\n:::img photo.jpg\nMore'), 6); // 1 + 4 + 1
  });
});

// --- nested dash lists (vi-695d2f20baa8, 2026-11-10) -------------------------
//
// The defect: each `- **Label**:` + indented-`  - ` paragraph classified
// label-value (the first line IS itself an item line, but only headings and
// table rows were excluded from being labels), so the card showed the literal
// string `- **Target Workloads**:` with raw dash AND asterisks, and the
// indented sub-items folded into one <li> with literal `- ` markers. The card
// below is the stored answer verbatim from the ledger (conversation
// vi-428cbb08a875, turn vi-695d2f20baa8).

const NESTED_HEADING = '### Specific Heavy Workloads Delegated to Mac';
const NESTED_PROSE =
  'The offloading rule and system documentation have been updated with your ' +
  'specific operational examples and cleanup protocol:';
const NESTED_TARGET =
  '- **Target Workloads**:\n' +
  '  - **Video creation & rendering**: Video pipelines, audio synthesis/composition, and media exports (e.g. content-creation repository).\n' +
  '  - **Drawing & CAD rendering**: Batch conversion, drawing processing, and rendering to PDF format.\n' +
  '  - **Other heavy resource tasks**: Long-running transforms or heavy compilation/conversion jobs.';
const NESTED_EXECUTION =
  '- **Execution Protocol**:\n' +
  '  - Maintain a designated working directory on the Mac for staging jobs.\n' +
  '  - Automatically clean up temporary files and scratch artifacts as soon as the task finishes to preserve Mac disk hygiene.\n' +
  '  - Transfer finished deliverables back to Windows seamlessly without dragging down local host performance.';
const NESTED_UPDATES =
  '- **System Updates**:\n' +
  '  - Updated [Preferences & Decisions](file:///C:/example%20repo/notes/Ecosystem%20KB/Preferences%20&%20Decisions.md) in the Ecosystem KB with the specific workload types and cleanup discipline.\n' +
  '  - Updated active feedback rule offload-cpu-intensive-to-mac ( -2b1c2e665bd3) in [feedback-rules.yaml](file:///C:/Users/user/.pa/feedback-rules.yaml).';
const NESTED_CARD = [
  NESTED_HEADING,
  NESTED_PROSE,
  NESTED_TARGET,
  NESTED_EXECUTION,
  NESTED_UPDATES,
].join('\n\n');

// Regression fixture: an EARLIER turn of the same conversation — flat dash
// list, no indented lines. Must classify IDENTICALLY before and after the
// nested change: three STRING items, lead:'', ordered:false.
const FLAT_CARD = [
  '### CPU-Intensive Tasks Offloaded to Mac',
  'Your directive has been permanently registered across our system memory:',
  [
    '- **Ecosystem Knowledge Base**: Documented in **Preferences & Decisions** under *Agentic Automation & Tooling*.',
    '- **Active Feedback Rules**: Added active system-wide rule offload-cpu-intensive-to-mac so all orchestrators, builders, and subagents prioritize routing heavy computation to the Mac.',
    '- **Resource Preservation**: Heavy CPU activities will be executed on the Mac to keep the primary Windows workstation fast and responsive.',
  ].join('\n'),
].join('\n\n');

function classifyParas(text: string): any[] {
  return shapes.splitAnswerBlocks(text)
    .filter((b: any) => b.kind === 'text')
    .map((b: any) => shapes.classifyBlock(b.text));
}

describe('nested dash lists (vi-695d2f20baa8): classifyBlock', () => {
  it('fixture card classifies per the acceptance table (heading/prose/3 nested lists)', () => {
    const classified = classifyParas(NESTED_CARD);
    assert.equal(classified.length, 5);
    assert.deepEqual(classified[0], {
      kind: 'heading', text: 'Specific Heavy Workloads Delegated to Mac', rest: '',
    });
    assert.equal(classified[1].kind, 'prose');
  });

  it('each `- **Label**:` + sub-item paragraph is a list with ONE object item and its subs', () => {
    const classified = classifyParas(NESTED_CARD);
    assert.deepEqual(classified[2], {
      kind: 'list', lead: '', ordered: false,
      items: [{
        text: '**Target Workloads**:',
        subs: [
          '**Video creation & rendering**: Video pipelines, audio synthesis/composition, and media exports (e.g. content-creation repository).',
          '**Drawing & CAD rendering**: Batch conversion, drawing processing, and rendering to PDF format.',
          '**Other heavy resource tasks**: Long-running transforms or heavy compilation/conversion jobs.',
        ],
      }],
    });
    assert.deepEqual(classified[3], {
      kind: 'list', lead: '', ordered: false,
      items: [{
        text: '**Execution Protocol**:',
        subs: [
          'Maintain a designated working directory on the Mac for staging jobs.',
          'Automatically clean up temporary files and scratch artifacts as soon as the task finishes to preserve Mac disk hygiene.',
          'Transfer finished deliverables back to Windows seamlessly without dragging down local host performance.',
        ],
      }],
    });
    assert.deepEqual(classified[4], {
      kind: 'list', lead: '', ordered: false,
      items: [{
        text: '**System Updates**:',
        subs: [
          'Updated [Preferences & Decisions](file:///C:/example%20repo/notes/Ecosystem%20KB/Preferences%20&%20Decisions.md) in the Ecosystem KB with the specific workload types and cleanup discipline.',
          'Updated active feedback rule offload-cpu-intensive-to-mac ( -2b1c2e665bd3) in [feedback-rules.yaml](file:///C:/Users/user/.pa/feedback-rules.yaml).',
        ],
      }],
    });
  });

  it('an indented-only paragraph (>=2 indented dashes) promotes as a flat string list', () => {
    assert.deepEqual(shapes.classifyBlock('  - a\n  - b'), {
      kind: 'list', lead: '', ordered: false, items: ['a', 'b'],
    });
  });

  it('a single indented dash line alone stays prose (>=2 marks required, as before)', () => {
    assert.equal(shapes.classifyBlock('  - a').kind, 'prose');
  });

  it('a sub item’s own continuation line folds into the sub, not the parent item', () => {
    assert.deepEqual(shapes.classifyBlock('- a\n  - s\ncont'), {
      kind: 'list', lead: '', ordered: false,
      items: [{ text: 'a', subs: ['s\ncont'] }],
    });
  });

  it('a flat column-0 dash list keeps plain string items (byte-identical shape)', () => {
    assert.deepEqual(shapes.classifyBlock('- a\n- b'), {
      kind: 'list', lead: '', ordered: false, items: ['a', 'b'],
    });
  });

  it('regression fixture classifies identically: 3 STRING items, lead, ordered:false', () => {
    const classified = classifyParas(FLAT_CARD);
    assert.equal(classified.length, 3);
    assert.deepEqual(classified[0], {
      kind: 'heading', text: 'CPU-Intensive Tasks Offloaded to Mac', rest: '',
    });
    assert.equal(classified[1].kind, 'prose');
    const list = classified[2];
    assert.equal(list.kind, 'list');
    assert.equal(list.lead, '');
    assert.equal(list.ordered, false);
    assert.ok(typeof list.items[0] === 'string', 'items must stay plain strings');
    assert.deepEqual(list.items, [
      '**Ecosystem Knowledge Base**: Documented in **Preferences & Decisions** under *Agentic Automation & Tooling*.',
      '**Active Feedback Rules**: Added active system-wide rule offload-cpu-intensive-to-mac so all orchestrators, builders, and subagents prioritize routing heavy computation to the Mac.',
      '**Resource Preservation**: Heavy CPU activities will be executed on the Mac to keep the primary Windows workstation fast and responsive.',
    ]);
  });

  it('existing corpus pins hold: STRAVA label stays label-value, Swiggy same-para stays label-value, bold-label dash list unchanged', () => {
    assert.deepEqual(shapes.classifyBlock(STRAVA_LABEL), {
      kind: 'label-value', label: 'Strava Title:', body: 'Hills + Strides 7K',
    });
    assert.equal(shapes.classifyBlock(SWIGGY_SAME_PARA).kind, 'label-value');
    const boldLabel = shapes.classifyBlock(BOLD_LABEL_DASH_LIST);
    assert.equal(boldLabel.kind, 'list');
    assert.ok(boldLabel.items.every((i: unknown) => typeof i === 'string'));
  });

  it('an item-mark first line is never a label (F1 mirror guard): dash falls to the list route, digit stays prose', () => {
    assert.deepEqual(shapes.classifyBlock('- X:\nbody here'), {
      kind: 'list', lead: '', ordered: false, items: ['X:\nbody here'],
    });
    assert.equal(shapes.classifyBlock('1) X:\nbody here').kind, 'prose');
  });
});

describe('nested dash lists (vi-695d2f20baa8): estimation + lead hygiene', () => {
  it('estimateAnswerLines counts lead + items + subs', () => {
    assert.equal(shapes.estimateAnswerLines('Plan\n- a\n  - s1\n  - s2\n- b'), 5);
  });

  it('estimateAnswerLines is unchanged for lists without subs', () => {
    assert.equal(shapes.estimateAnswerLines('Plan\n- a\n- b'), 3);
  });

  it('stripAnswerMarkers strips INDENTED sub-item dashes too (IN SHORT lead hygiene)', () => {
    assert.equal(shapes.stripAnswerMarkers('Intro\n- item one\n  - sub item'), 'Intro item one sub item');
    assert.equal(shapes.stripAnswerMarkers(NESTED_CARD).includes('- '), false,
      'the IN SHORT lead must never show a literal dash');
  });
});

// --- quoted-'>' tag scanning (U-EXFIL round 6, 2026-11-27) --------------------
// The round-5 verify (uexfil-guard-VERIFY.md §12) measured the F3 bypass: a
// `>` inside a quoted attribute value ends every `[^>]*` tag regex early —
// the builder strips AND the guard's string sanitizer both stop mid-tag while
// the browser tokenizer reads the full tag — so
// `<link href="//h/a>b" rel=preconnect>` beacons on the guarded build
// (dnsEv 4=4 with BASE). Round 6 replaces every `[^>]*`-style tag regex in
// the builder strips and the runtime string sanitizer with ONE quote-aware
// tag scanner (tokenizer-accurate extents: "…"/'…'/unquoted values, a `>`
// inside a value never ends a tag, a quote inside an unquoted value is a
// value character, attribute values entity-decoded before the token tests),
// byte-shared between public/answer-shapes.js and public/frame-guard.js —
// the vi-scan twin pin below fails if the two copies drift. Red-first on the
// bfbb094 (round-5) builder; q4 (rel-before-href) and q6 (entity `>`) are
// measured already-closed on the round-5 build (E2E: 0 on guard, 4 on BASE)
// and stay as regression legs.
describe('rawHtmlFrameDocument: quoted-> tag scanning (U-EXFIL round 6)', () => {
  const F3 = '<link href="//h.invalid/a>b" rel=preconnect>';
  const F3_SQ = "<link href='//h.invalid/a>b' rel=preconnect>";
  const F3_ATTR = "<link data-x='a>b' rel=preconnect href=//h.invalid/>";
  const F3_RELFIRST = '<link rel=preconnect href="//h.invalid/a>b">';
  const F3_CASE = "<LINK HREF='//h.invalid/a>b' REL=PRECONNECT>";
  const F3_ENTITY = '<link href="//h.invalid/a&gt;b" rel=preconnect>';
  const F3_RELDEC = '<link rel="pre&#99;onnect" href="//h.invalid/">';
  const F3_NL = '<link href="//h.invalid/a>b\n/c" rel=preconnect>';

  it('stripFrameLinks drops every quoted-> prefetch link whole, in every variant (F3 + ruling variants + entity-rel)', () => {
    for (const c of [F3, F3_SQ, F3_ATTR, F3_RELFIRST, F3_CASE, F3_ENTITY, F3_RELDEC, F3_NL]) {
      assert.equal(shapes.stripFrameLinks('x' + c + 'y'), 'xy', 'must drop the whole tag: ' + c);
    }
  });

  it('stripFrameLinks leaves honest links and entity text byte-identical (no over-strip)', () => {
    const keep = '<link rel=stylesheet href="/a>b.css"><link REL="icon" href="x.ico">';
    assert.equal(shapes.stripFrameLinks(keep), keep, 'an honest link whose quoted value carries > survives byte-identical');
    const honest = '<p>5 &gt; 3 &amp; 7</p><div data-x="a>b">t</div>';
    assert.equal(shapes.stripFrameLinks(honest), honest, 'entity text and quoted-> data attributes are not tags');
  });

  it('a frame document carrying the F3 vector has no link tag left in its body', () => {
    const doc = shapes.rawHtmlFrameDocument('<p id=p>h</p>' + F3 + F3_SQ + F3_RELDEC);
    const body = doc.slice(doc.indexOf('<body>') + 6, -'</body></html>'.length);
    assert.ok(!body.includes('<link'), 'no <link survives in the body: ' + body);
    assert.ok(body.includes('<p id=p>h</p>'), 'honest content survives');
  });

  it('stripNestedFrames reads quoted-> extents: paired content and fallback go with the tag, honest quoted-> text survives', () => {
    assert.equal(shapes.stripNestedFrames('<iframe srcdoc="<p>a>b</p>"></iframe>x'), 'x');
    assert.equal(shapes.stripNestedFrames('<object data-x="a>b">fb</object>y'), 'y');
    const honest = '<p title="x>y">t</p><div data-x="&lt;iframe&gt;">u</div><embedded><iframey>';
    assert.equal(shapes.stripNestedFrames(honest), honest);
  });

  it('stripNavBeacons renames nav attrs across quoted-> values and drops the quoted-> refresh meta (hash exemption intact)', () => {
    assert.equal(
      shapes.stripNavBeacons('<a href="/x>y" ping="//h.invalid/p">t</a>'),
      '<a data-vi-href="/x>y" data-vi-ping="//h.invalid/p">t</a>',
      'ping after a quoted-> href must still be renamed');
    assert.equal(
      shapes.stripNavBeacons('<meta data-x="a>b" http-equiv=refresh content="2;url=//h.invalid/">'),
      '', 'a refresh meta whose quoted-> attribute precedes http-equiv must drop whole');
    assert.equal(
      shapes.stripNavBeacons('<a href="#x>y" ping="/p">j</a>'),
      '<a href="#x>y" data-vi-ping="/p">j</a>',
      'the hash-only href stays live byte-identical, the ping still moves');
    assert.equal(
      shapes.stripNavBeacons('<a href="/x>y">plain</a>'),
      '<a data-vi-href="/x>y">plain</a>');
  });

  // A minimal DOM-shaped stub realm for the sanitizer pins (same discipline
  // as the round-2/3/5 realms: patches land on the stub realm's own
  // prototypes; only the members the sanitizer touches are modelled).
  function makeScanRealm(): any {
    const RTC_NAMES = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate', 'RTCSessionDescription'];
    const DocProto: any = {
      createElement(tag: string) { return { tagName: String(tag).toUpperCase() }; },
      createElementNS(_ns: string, tag: string) { return { tagName: String(tag).toUpperCase() }; },
      write() { /* stock stand-in */ },
      writeln() { /* stock stand-in */ },
      open() { return Object.create(DocProto); },
      addEventListener() { /* stub */ },
      querySelectorAll() { return []; },
    };
    const doc: any = Object.create(DocProto);
    const proto: any = {};
    for (const n of RTC_NAMES) {
      const live = function () { /* live stand-in */ };
      Object.defineProperty(proto, n, { configurable: true, enumerable: true, get() { return live; }, set() { /* x */ } });
    }
    const win: any = Object.create(proto);
    win.Object = Object;
    win.document = doc;
    const ElementP: any = {};
    Object.defineProperty(ElementP, 'innerHTML', {
      configurable: true, enumerable: true,
      get() { return (this as any).__html || ''; },
      set(v: string) { (this as any).__html = v; },
    });
    win.Element = { prototype: ElementP };
    win.Node = { prototype: { appendChild(...kids: any[]) { return kids[0]; } } };
    win.HTMLIFrameElement = function () { /* stub class */ };
    Object.defineProperty(win.HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true, enumerable: true, get() { return (this as any).__cw || null; },
    });
    return { win, doc, DocProto, ElementP };
  }

  it('the guard string sanitizer drops every quoted-> link/meta whole via innerHTML (all variants)', () => {
    const r = makeScanRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const el: any = Object.create(r.ElementP);
    for (const c of [F3, F3_SQ, F3_ATTR, F3_RELFIRST, F3_CASE, F3_ENTITY, F3_RELDEC, F3_NL]) {
      el.innerHTML = c + '<p>k</p>';
      assert.equal(el.__html, '<p>k</p>', 'sanitizer must drop whole: ' + c);
    }
    el.innerHTML = '<meta data-x="a>b" http-equiv=refresh content="2;url=//h.invalid/"><b>t</b>';
    assert.equal(el.__html, '<b>t</b>', 'the quoted-> refresh meta is dropped');
    el.innerHTML = '<a href="/x>y" ping="//h.invalid/p">t</a>';
    assert.equal(el.__html, '<a data-vi-href="/x>y" data-vi-ping="//h.invalid/p">t</a>', 'nav attrs move across quoted-> values');
  });

  it('the guard string sanitizer keeps honest quoted-> html byte-identical (modulo the disclosed hash-href twin rename)', () => {
    const r = makeScanRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const el: any = Object.create(r.ElementP);
    const keep = '<p>5 &gt; 3</p><link rel=stylesheet href="/a>b.css"><div data-x="a>b">t</div>';
    el.innerHTML = keep;
    assert.equal(el.__html, keep, 'honest quoted-> html rides through untouched');
    el.innerHTML = '<a href="#x>y">toc</a>';
    assert.equal(el.__html, '<a data-vi-href="#x>y">toc</a>',
      'script-injected strings move even hash-only hrefs (the round-3 disclosed behavior, quoted-> intact)');
  });

  it('the vi-scan twin: ONE scanner shared byte-exactly by the builder strips and the guard sanitizer', () => {
    const begin = '/* vi-scan:begin';
    const end = 'vi-scan:end */';
    const extract = (src: string) => {
      // lastIndexOf: answer-shapes.js carries the guard TWICE (the
      // RAW_FRAME_GUARD literal is the JSON-escaped canonical text — its
      // escaped region bytes must not shadow the real region below it)
      const a = src.lastIndexOf(begin);
      const b = src.lastIndexOf(end);
      assert.ok(a >= 0 && b > a, 'the vi-scan region exists');
      return src.slice(a, b + end.length);
    };
    const builder = extract(readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8'));
    const guard = extract(readFileSync(join(PKG_ROOT, 'public', 'frame-guard.js'), 'utf8'));
    assert.ok(builder.length > 400, 'the region is the real scanner, not a stub');
    assert.equal(builder, guard, 'the two copies drifted — the builder and the sanitizer would parse tags differently');
  });
});

// --- every pin lands on EVERY prototype level (U-EXFIL ROUND 8, 2026-11-27) --
// F5 (round-7 verify §R7V-9): the write/writeln/open throw pins landed on the
// document instance and ONE prototype level — the shape every stub realm
// presented — but a real browser document owns those methods at TWO levels
// (instance → HTMLDocument.prototype → Document.prototype), and the
// un-pinned Document.prototype level kept the natives, so a captured native
// invoked via .call/.apply/Reflect (a [[Call]] does no property lookup)
// resurrected the F4 split-write beacon on the guarded build. The same
// second-level shape exists for createElement/createElementNS (native on the
// deeper level, shadow pinned on the nearer) and click (native on the shared
// HTMLElement prototype, shadow pinned on the anchor/area prototype). The fix
// walks the FULL prototype chain and replaces every own definition, frozen.
// The realm below models the real owning shape, and the self-audit walks each
// pinned name through the full chain asserting no reachable native remains.
describe('RAW_FRAME_GUARD: every pinned member is frozen on EVERY prototype level (U-EXFIL round 8)', () => {
  const WRITE_NAMES = ['write', 'writeln', 'open'];
  const RTC_NAMES = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate', 'RTCSessionDescription'];

  // A browser-shaped realm: the document owns write/writeln/open and
  // createElement/createElementNS at BOTH prototype levels; the window owns
  // the RTC accessors at TWO prototype levels; anchor href/click ride a
  // second owning level (a modeled shared HTML-element prototype between the
  // anchor prototype and the element prototype — the shape a shared base
  // level presents). Only members the guard pins are modeled.
  function makeBrowserRealm(): any {
    function mkDocLevel(): any {
      return {
        write() { /* live stand-in */ },
        writeln() { /* live stand-in */ },
        open() { return {}; },
        createElement(tag: string) { return { tagName: String(tag).toUpperCase(), __made: 1 }; },
        createElementNS(_ns: string, tag: string) { return { tagName: String(tag).toUpperCase(), __made: 1 }; },
      };
    }
    const htmlDocProto: any = mkDocLevel();
    const docProto: any = mkDocLevel();
    const nodeProto: any = {
      appendChild(...kids: any[]) { return kids[0]; },
      insertBefore(...kids: any[]) { return kids[0]; },
      append() { /* live stand-in */ },
      prepend() { /* live stand-in */ },
      replaceChild(k: any) { return k; },
    };
    const eventTargetProto: any = {};
    Object.setPrototypeOf(docProto, nodeProto);
    Object.setPrototypeOf(nodeProto, eventTargetProto);
    Object.setPrototypeOf(htmlDocProto, docProto);
    const doc: any = Object.create(htmlDocProto);
    doc.handlers = [] as any[];
    doc.addEventListener = function (type: string, fn: any) { doc.handlers.push([type, fn]); };
    doc.querySelectorAll = function () { return []; };
    doc.body = { appendChild() { /* stub */ } };
    doc.documentElement = { appendChild() { /* stub */ } };
    doc.head = { appendChild() { /* stub */ } };

    const elementProto: any = {
      insertAdjacentHTML() { /* live stand-in */ },
      setHTMLUnsafe() { /* live stand-in */ },
      setHTML() { /* live stand-in */ },
      replaceWith() { /* live stand-in */ },
      after() { /* live stand-in */ },
      before() { /* live stand-in */ },
      insertAdjacentElement() { /* live stand-in */ },
      setAttribute(n: string, v: string) { (this as any)['attr:' + n] = v; },
      setAttributeNS(_ns: string, n: string, v: string) { (this as any)['attr:' + n] = v; },
      setAttributeNode(a: any) { return a; },
      setAttributeNodeNS(a: any) { return a; },
      toggleAttribute(n: string, force?: boolean) { return !!force; },
    };
    Object.defineProperty(elementProto, 'innerHTML', {
      configurable: true, enumerable: true,
      get() { return (this as any).__html || ''; },
      set(v: string) { (this as any).__html = v; },
    });
    Object.defineProperty(elementProto, 'outerHTML', {
      configurable: true, enumerable: true,
      get() { return (this as any).__html || ''; },
      set(v: string) { (this as any).__html = v; },
    });
    Object.defineProperty(elementProto, 'attributes', {
      configurable: true, enumerable: true,
      get() { return (this as any).__attrs || { setNamedItem() { return null; }, setNamedItemNS() { return null; } }; },
    });
    // the modeled SHARED base level between the anchor prototype and the
    // element prototype — owning click (as the real HTMLElement prototype
    // does) and href, so second-level owning shapes are exercised
    const sharedHtmlProto: any = {
      click() { /* live stand-in */ },
    };
    Object.defineProperty(sharedHtmlProto, 'href', {
      configurable: true, enumerable: true,
      get() { return (this as any).__href || ''; },
      set(v: string) { (this as any).__href = v; },
    });
    Object.setPrototypeOf(sharedHtmlProto, elementProto);

    function mkElemProto(extra: any, owner: any): any {
      const p: any = Object.create(owner);
      for (const k of Object.keys(extra)) p[k] = extra[k];
      return p;
    }
    const anchorProto = mkElemProto({
      click() { /* live stand-in (shadow of the shared level) */ },
    }, sharedHtmlProto);
    Object.defineProperty(anchorProto, 'href', {
      configurable: true, enumerable: true,
      get() { return (this as any).__href || ''; },
      set(v: string) { (this as any).__href = v; },
    });
    Object.defineProperty(anchorProto, 'ping', {
      configurable: true, enumerable: true,
      get() { return (this as any).__ping || ''; },
      set(v: string) { (this as any).__ping = v; },
    });
    const areaProto = mkElemProto({}, sharedHtmlProto);
    Object.defineProperty(areaProto, 'href', {
      configurable: true, enumerable: true,
      get() { return (this as any).__href || ''; },
      set(v: string) { (this as any).__href = v; },
    });
    Object.defineProperty(areaProto, 'ping', {
      configurable: true, enumerable: true,
      get() { return (this as any).__ping || ''; },
      set(v: string) { (this as any).__ping = v; },
    });
    const linkProto = mkElemProto({}, elementProto);
    Object.defineProperty(linkProto, 'rel', {
      configurable: true, enumerable: true,
      get() { return (this as any).__rel || ''; },
      set(v: string) { (this as any).__rel = v; },
    });
    Object.defineProperty(linkProto, 'href', {
      configurable: true, enumerable: true,
      get() { return (this as any).__href || ''; },
      set(v: string) { (this as any).__href = v; },
    });
    Object.defineProperty(linkProto, 'as', {
      configurable: true, enumerable: true,
      get() { return (this as any).__as || ''; },
      set(v: string) { (this as any).__as = v; },
    });
    const relListStub = { value: '', add() { /* stub */ }, replace() { /* stub */ }, toggle() { return !1; } };
    Object.defineProperty(linkProto, 'relList', {
      configurable: true, enumerable: true,
      get() { return relListStub; },
    });
    const metaProto = mkElemProto({}, elementProto);
    Object.defineProperty(metaProto, 'httpEquiv', {
      configurable: true, enumerable: true,
      get() { return (this as any).__he || ''; },
      set(v: string) { (this as any).__he = v; },
    });
    Object.defineProperty(metaProto, 'content', {
      configurable: true, enumerable: true,
      get() { return (this as any).__c || ''; },
      set(v: string) { (this as any).__c = v; },
    });
    const formProto = mkElemProto({
      submit() { /* live stand-in */ },
      requestSubmit() { /* live stand-in */ },
    }, elementProto);
    Object.defineProperty(formProto, 'action', {
      configurable: true, enumerable: true,
      get() { return (this as any).__action || ''; },
      set(v: string) { (this as any).__action = v; },
    });
    const buttonProto = mkElemProto({}, formProto);
    Object.defineProperty(buttonProto, 'formAction', {
      configurable: true, enumerable: true,
      get() { return (this as any).__fa || ''; },
      set(v: string) { (this as any).__fa = v; },
    });
    const inputProto = mkElemProto({}, formProto);
    Object.defineProperty(inputProto, 'formAction', {
      configurable: true, enumerable: true,
      get() { return (this as any).__fa || ''; },
      set(v: string) { (this as any).__fa = v; },
    });
    const iframeProto = mkElemProto({}, elementProto);
    const frameProto = mkElemProto({}, elementProto);
    for (const [nm, own] of [['contentWindow', '__cw'], ['contentDocument', '__cd']] as const) {
      for (const p of [iframeProto, frameProto]) {
        Object.defineProperty(p, nm, {
          configurable: true, enumerable: true,
          get() { return (this as any)[own] || null; },
        });
      }
    }
    const namedNodeMapProto: any = {
      setNamedItem(a: any) { return a; },
      setNamedItemNS(a: any) { return a; },
    };
    const attrProto: any = {};
    Object.defineProperty(attrProto, 'value', {
      configurable: true, enumerable: true,
      get() { return (this as any).__v || ''; },
      set(v: string) { (this as any).__v = v; },
    });
    const rangeProto: any = { createContextualFragment() { return {}; } };
    const domParserProto: any = { parseFromString() { return {}; } };
    const shadowRootProto: any = {};
    Object.defineProperty(shadowRootProto, 'innerHTML', {
      configurable: true, enumerable: true,
      get() { return (this as any).__html || ''; },
      set(v: string) { (this as any).__html = v; },
    });

    const winProto2: any = {};
    const winProto: any = Object.create(winProto2);
    for (const n of RTC_NAMES) {
      for (const lvl of [winProto, winProto2]) {
        const live = function () { /* live stand-in */ };
        Object.defineProperty(lvl, n, { configurable: true, enumerable: true, get() { return live; }, set() { /* x */ } });
      }
    }
    const win: any = Object.create(winProto);
    win.Object = Object;
    win.Reflect = Reflect;
    win.document = doc;
    win.Element = { prototype: elementProto };
    win.Node = { prototype: nodeProto };
    win.Range = { prototype: rangeProto };
    win.DOMParser = function () { /* stub class */ };
    (win.DOMParser as any).prototype = domParserProto;
    win.ShadowRoot = { prototype: shadowRootProto };
    win.NamedNodeMap = { prototype: namedNodeMapProto };
    win.Attr = { prototype: attrProto };
    win.HTMLAnchorElement = function () { /* stub class */ };
    (win.HTMLAnchorElement as any).prototype = anchorProto;
    win.HTMLAreaElement = function () { /* stub class */ };
    (win.HTMLAreaElement as any).prototype = areaProto;
    win.HTMLLinkElement = function () { /* stub class */ };
    (win.HTMLLinkElement as any).prototype = linkProto;
    win.HTMLMetaElement = function () { /* stub class */ };
    (win.HTMLMetaElement as any).prototype = metaProto;
    win.HTMLFormElement = function () { /* stub class */ };
    (win.HTMLFormElement as any).prototype = formProto;
    win.HTMLButtonElement = function () { /* stub class */ };
    (win.HTMLButtonElement as any).prototype = buttonProto;
    win.HTMLInputElement = function () { /* stub class */ };
    (win.HTMLInputElement as any).prototype = inputProto;
    win.HTMLIFrameElement = function () { /* stub class */ };
    (win.HTMLIFrameElement as any).prototype = iframeProto;
    win.HTMLFrameElement = function () { /* stub class */ };
    (win.HTMLFrameElement as any).prototype = frameProto;
    return {
      win, doc, htmlDocProto, docProto, nodeProto, eventTargetProto,
      elementProto, sharedHtmlProto, anchorProto, areaProto, linkProto, metaProto,
      formProto, buttonProto, inputProto, iframeProto, frameProto,
      namedNodeMapProto, attrProto, rangeProto, domParserProto, shadowRootProto,
      winProto, winProto2,
    };
  }

  // THE SELF-AUDIT (the ruling's check): walk every pinned name through the
  // FULL prototype chain of the browser-shaped realm; at EVERY level that
  // owns a definition, the descriptor must be frozen (non-configurable;
  // value forms non-writable) and must NOT be the realm's original native.
  // Runs as its own test AND as the shared assertions behind the behavioral
  // pins below.
  const PINNED: Array<[string, (r: any) => any, string[]]> = [
    ['document instance', (r) => r.doc, [...WRITE_NAMES, 'createElement', 'createElementNS']],
    ['html-doc prototype', (r) => r.htmlDocProto, [...WRITE_NAMES, 'createElement', 'createElementNS']],
    ['document prototype', (r) => r.docProto, [...WRITE_NAMES, 'createElement', 'createElementNS']],
    ['window instance', (r) => r.win, RTC_NAMES],
    ['window prototype', (r) => r.winProto, RTC_NAMES],
    ['window prototype level 2', (r) => r.winProto2, RTC_NAMES],
    ['element prototype', (r) => r.elementProto,
      ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'setHTMLUnsafe', 'setHTML',
        'replaceWith', 'after', 'before', 'insertAdjacentElement',
        'setAttribute', 'setAttributeNS', 'setAttributeNode', 'setAttributeNodeNS',
        'toggleAttribute', 'attributes']],
    ['node prototype', (r) => r.nodeProto, ['appendChild', 'insertBefore', 'append', 'prepend', 'replaceChild']],
    ['range prototype', (r) => r.rangeProto, ['createContextualFragment']],
    ['domparser prototype', (r) => r.domParserProto, ['parseFromString']],
    ['shadowroot prototype', (r) => r.shadowRootProto, ['innerHTML']],
    ['link prototype', (r) => r.linkProto, ['rel', 'href', 'as', 'relList']],
    ['meta prototype', (r) => r.metaProto, ['httpEquiv', 'content']],
    ['anchor prototype', (r) => r.anchorProto, ['href', 'ping', 'click']],
    ['shared html prototype', (r) => r.sharedHtmlProto, ['href', 'click']],
    ['area prototype', (r) => r.areaProto, ['href', 'ping', 'click']],
    ['form prototype', (r) => r.formProto, ['action', 'submit', 'requestSubmit']],
    ['button prototype', (r) => r.buttonProto, ['formAction']],
    ['input prototype', (r) => r.inputProto, ['formAction']],
    ['iframe prototype', (r) => r.iframeProto, ['contentWindow', 'contentDocument']],
    ['frame prototype', (r) => r.frameProto, ['contentWindow', 'contentDocument']],
    ['namednodemap prototype', (r) => r.namedNodeMapProto, ['setNamedItem', 'setNamedItemNS']],
    ['attr prototype', (r) => r.attrProto, ['value']],
  ];

  function chainOf(o: any): any[] {
    const out: any[] = [];
    let cur = o, guard = 0;
    while (cur && guard++ < 9 && !out.includes(cur)) { out.push(cur); cur = Object.getPrototypeOf(cur); }
    return out;
  }

  interface AuditFinding { msg: string }
  function auditChain(r: any): AuditFinding[] {
    const findings: AuditFinding[] = [];
    for (const [label, get, names] of PINNED) {
      const base = get(r);
      const levels = chainOf(base);
      for (const n of names) {
        for (let i = 0; i < levels.length; i++) {
          const d = Object.getOwnPropertyDescriptor(levels[i], n);
          if (!d) continue;
          const where = label + '.' + n + '@level' + i;
          if (d.configurable !== false) findings.push({ msg: where + ' configurable' });
          if ('value' in d && d.writable !== false) findings.push({ msg: where + ' writable' });
        }
      }
    }
    return findings;
  }

  // originals captured BEFORE install: (level, name) -> original own member
  function captureOriginals(r: any): Map<any, Map<string, any>> {
    const out = new Map();
    for (const [, get, names] of PINNED) {
      for (const lvl of chainOf(get(r))) {
        for (const n of names) {
          const d = Object.getOwnPropertyDescriptor(lvl, n);
          if (!d) continue;
          if (!out.has(lvl)) out.set(lvl, new Map());
          if (!out.get(lvl).has(n)) out.get(lvl).set(n, 'value' in d ? d.value : d.set);
        }
      }
    }
    return out;
  }

  function auditNoNativeRemains(r: any, originals: Map<any, Map<string, any>>): AuditFinding[] {
    const findings: AuditFinding[] = [];
    for (const [label, get, names] of PINNED) {
      const base = get(r);
      for (const lvl of chainOf(base)) {
        for (const n of names) {
          const d = Object.getOwnPropertyDescriptor(lvl, n);
          if (!d) continue;
          const orig = originals.get(lvl)?.get(n);
          if (orig === undefined) continue;
          const cur = 'value' in d ? d.value : d.set;
          const where = label + '.' + n + '@' + (lvl === base ? 'base' : 'proto');
          if (cur === orig) findings.push({ msg: where + ' still the original native' });
        }
      }
    }
    return findings;
  }

  it('self-audit: every pinned name is frozen and de-natived on EVERY owning prototype level', () => {
    const r = makeBrowserRealm();
    const originals = captureOriginals(r);
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const frozen = auditChain(r);
    assert.deepEqual(frozen.map((f) => f.msg), [], 'every pinned member must be frozen at every owning level');
    const native = auditNoNativeRemains(r, originals);
    assert.deepEqual(native.map((f) => f.msg), [], 'no reachable native may remain at any owning level');
  });

  it('captured natives from the DEEPER document prototype level cannot write: call/apply/Reflect/bind all throw', () => {
    const r = makeBrowserRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    for (const n of WRITE_NAMES) {
      const deep = (r.docProto as any)[n];
      assert.throws(() => deep.call(r.doc), n + ': Document-prototype captured native via .call must throw');
      assert.throws(() => deep.apply(r.doc, []), n + ': captured native via .apply must throw');
      assert.throws(() => Reflect.apply(deep, r.doc, []), n + ': captured native via Reflect.apply must throw');
      assert.throws(() => deep.bind(r.doc)(), n + ': captured native via .bind must throw');
      const d = Object.getOwnPropertyDescriptor(r.docProto, n)!;
      assert.equal(d.writable, false, n + ': deep level non-writable');
      assert.equal(d.configurable, false, n + ': deep level non-configurable');
      assert.throws(() => Object.defineProperty(r.docProto, n, { value: function () { /* live */ }, writable: true, configurable: true }),
        n + ': deep-level redefine must fail');
    }
  });

  it('captured createElement/createElementNS from the DEEPER level cannot mint nested frames or links', () => {
    const r = makeBrowserRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    assert.throws(() => (r.docProto as any).createElement.call(r.doc, 'iframe'), 'deep createElement(iframe) must throw');
    assert.throws(() => (r.docProto as any).createElementNS.call(r.doc, 'http://www.w3.org/1999/xhtml', 'iframe'), 'deep createElementNS(iframe) must throw');
    assert.throws(() => (r.htmlDocProto as any).createElement.call(r.doc, 'iframe'), 'near createElement(iframe) must throw');
    // the honest surface keeps working: a non-frame tag still mints an element
    const el: any = r.doc.createElement('p');
    assert.ok(el && String(el.tagName).toLowerCase() === 'p', 'honest createElement(p) still works');
    const el2: any = (r.docProto as any).createElement.call(r.doc, 'p');
    assert.ok(el2 && String(el2.tagName).toLowerCase() === 'p', 'deep captured createElement(p) still works');
  });

  it('click is inert via the SHARED base prototype level too (HTMLElement-shaped second owner)', () => {
    const r = makeBrowserRealm();
    new Function('window', shapes.RAW_FRAME_GUARD)(r.win);
    const a = Object.create(r.anchorProto);
    assert.doesNotThrow(() => a.click(), 'anchor click stays a silent no-op');
    assert.doesNotThrow(() => (r.sharedHtmlProto as any).click.call(a), 'shared-level captured click is the no-op pin, not the native');
    assert.equal(Object.getOwnPropertyDescriptor(r.sharedHtmlProto, 'click')!.writable, false, 'shared-level click non-writable');
    assert.equal(Object.getOwnPropertyDescriptor(r.sharedHtmlProto, 'click')!.configurable, false, 'shared-level click non-configurable');
  });

  it('a nested browser-shaped realm handed over through the hooked contentWindow getter gets the same full-chain pins', () => {
    const top = makeBrowserRealm();
    const child = makeBrowserRealm();
    const el: any = Object.create(top.iframeProto);
    el.__cw = child.win;
    new Function('window', shapes.RAW_FRAME_GUARD)(top.win);
    const cw = el.contentWindow;
    for (const n of WRITE_NAMES) {
      assert.throws(() => (cw.document as any)[n](), 'child realm ' + n + ' throws');
      const deepDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Object.getPrototypeOf(cw.document)), n);
      assert.ok(deepDesc && deepDesc.configurable === false, 'child realm deep-level ' + n + ' pin is frozen');
    }
  });

  it('a realm whose document is a BARE LITERAL must never pin the shared Object.prototype (no intrinsic pollution)', () => {
    // the round-1-era stub shape: document as a plain literal — its prototype
    // IS the shared Object.prototype, and pinning there would break every
    // later strict-mode own-assignment in the realm. The guard must refuse
    // the shared intrinsic as a pin target and as a walk level.
    const win: any = {
      document: {
        addEventListener() { /* stub */ },
        createElement() { return {}; },
        querySelectorAll() { return []; },
      },
    };
    for (const n of RTC_NAMES) win[n] = function () { /* live stand-in */ };
    new Function('window', shapes.RAW_FRAME_GUARD)(win);
    for (const n of ['write', 'writeln', 'open', 'createElement', 'createElementNS', ...RTC_NAMES]) {
      assert.equal(Object.getOwnPropertyDescriptor(Object.prototype, n), undefined,
        'Object.prototype must stay clean of ' + n);
    }
    // the literal document's OWN methods stay the page's own (an instance
    // level the write pins shadow, but nothing the walk may rewrite)
    assert.doesNotThrow(() => (win.document as any).createElement('iframe'), 'the literal own createElement stays untouched');
    assert.throws(() => (win.document as any).write(), 'the write pin still shadows the literal document');
  });
});
