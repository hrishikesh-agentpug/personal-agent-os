/**
 * The annotation voice-slot twin pin (WP-A3, 2026-10-22).
 *
 * Two producers must agree on ONE thing: the shape of a voice slot line.
 *
 *   * the client (public/annotate-core.js) writes a placeholder per voice
 *     annotation — "🎙 your first recording", "🎙 your second recording", … —
 *     into the composed request text;
 *   * the python write-back (scripts/task_transcribe.py) replaces those
 *     placeholders IN ORDER with the per-slot transcripts, and can only find
 *     them if its regex matches the lines the client actually wrote.
 *
 * If the two drift apart, every transcript lands in the wrong place (or the
 * write-back silently falls back to the legacy merge) and NOTHING else goes
 * red: the client has no test for a python regex, and the python has no test
 * for a client string. This file is that seam.
 *
 * Both sides are read by SOURCE EXTRACTION (no hand-copied literals), and the
 * python regex is then driven over the REAL lines the client produces — the
 * reply text built by the real buildAnnotationReplyText, evaluated in the
 * answer-shapes/annotate-core sandbox idiom — so a drift on either side
 * turns this file red instead of shipping a mis-placed transcript.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const CORE_JS = readFileSync(join(PKG_ROOT, 'public', 'annotate-core.js'), 'utf8');
const TASK_TRANSCRIBE_PY = readFileSync(join(PKG_ROOT, 'scripts', 'task_transcribe.py'), 'utf8');

// U+1F399 (studio microphone) + ' your ' — written as an escape so the pin
// cannot be broken by an editor mangling the glyph.
const EXPECTED_PREFIX = '\u{1F399} your ';
const EXPECTED_SUFFIX = ' recording';

// --- client side (public/annotate-core.js) -------------------------------------

function extractJsOrdinals(): string[] {
  const block = /var ANN_ORDINALS = \[([\s\S]*?)\];/.exec(CORE_JS);
  assert.ok(block, 'ANN_ORDINALS not found in public/annotate-core.js');
  return [...block[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

function extractJsAffix(name: string): string {
  const found = new RegExp(`var ${name} = '([^']*)';`).exec(CORE_JS);
  assert.ok(found, `${name} not found in public/annotate-core.js`);
  return found[1];
}

// --- python side (scripts/task_transcribe.py) ----------------------------------

function extractPyOrdinals(): string[] {
  const found = /ANN_SLOT_ORDINALS = \(([\s\S]*?)\)/.exec(TASK_TRANSCRIBE_PY);
  assert.ok(found, 'ANN_SLOT_ORDINALS not found in scripts/task_transcribe.py');
  return [...found[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

/** The raw-string literals the python regex is assembled from. */
function extractPyRegexLiterals(): string[] {
  const found = /^ANN_SLOT_LINE_RE = re\.compile\((.*)\)\s*$/m.exec(TASK_TRANSCRIBE_PY);
  assert.ok(found, 'ANN_SLOT_LINE_RE not found in scripts/task_transcribe.py');
  return [...found[1].matchAll(/r'([^']*)'/g)].map((m) => m[1]);
}

/** The literal prefix/suffix of the python regex, read off its own source. */
function extractPyAffixes(): { prefix: string; suffix: string } {
  const literals = extractPyRegexLiterals();
  assert.equal(literals.length, 2, 'the python slot-line regex must be built from two raw strings');
  const head = literals[0];
  const tail = literals[1];
  assert.ok(head.startsWith('^'), `unexpected regex head: ${head}`);
  assert.ok(head.endsWith('(?:'), `unexpected regex head: ${head}`);
  const close = tail.indexOf(')');
  assert.ok(close > 0, `unexpected regex tail: ${tail}`);
  assert.ok(tail.endsWith('$'), `unexpected regex tail: ${tail}`);
  return { prefix: head.slice(1, -3), suffix: tail.slice(close + 1, -1) };
}

/** The python regex exactly as the script compiles it. */
function pySlotPattern(ordinals: string[]): string {
  const literals = extractPyRegexLiterals();
  return literals[0] + ordinals.join('|') + literals[1];
}

// --- the real client (evaluated, not re-implemented) ---------------------------

interface Annotation {
  quote: string;
  comment?: string;
  voiceSecs?: number;
  createdAt: number;
}

function loadCore(): { buildAnnotationReplyText: (anns: Annotation[], label: string) => string;
                       annOrdinalWord: (n: number) => string } {
  const factory = new Function(
    'document', 'window', 'localStorage',
    CORE_JS + '\n; return { buildAnnotationReplyText: buildAnnotationReplyText, ' +
      'annOrdinalWord: annOrdinalWord };'
  );
  return factory(undefined, undefined, undefined) as {
    buildAnnotationReplyText: (anns: Annotation[], label: string) => string;
    annOrdinalWord: (n: number) => string;
  };
}

// --- the pin -------------------------------------------------------------------

const jsOrdinals = extractJsOrdinals();
const jsPrefix = extractJsAffix('ANN_VOICE_SLOT_PREFIX');
const jsSuffix = extractJsAffix('ANN_VOICE_SLOT_SUFFIX');
const pyOrdinals = extractPyOrdinals();
const pyAffixes = extractPyAffixes();
const pyPattern = pySlotPattern(pyOrdinals);
const pySlotRe = new RegExp(pyPattern);

describe('annotation voice slots: client and python agree', () => {
  it('both sides carry the same ordinal words, in the same order', () => {
    assert.ok(jsOrdinals.length > 0, 'the client must define its ordinal words');
    assert.deepEqual(pyOrdinals, jsOrdinals,
      'the python slot-line regex and the client ordinal list drifted apart');
  });

  it('both sides carry the same prefix and suffix literals', () => {
    assert.equal(jsPrefix, EXPECTED_PREFIX);
    assert.equal(jsSuffix, EXPECTED_SUFFIX);
    assert.equal(pyAffixes.prefix, jsPrefix);
    assert.equal(pyAffixes.suffix, jsSuffix);
  });

  it('the python regex is anchored on the extracted prefix and suffix', () => {
    assert.ok(pyPattern.startsWith('^' + pyAffixes.prefix), pyPattern);
    assert.ok(pyPattern.endsWith(pyAffixes.suffix + '$'), pyPattern);
  });

  it('the python regex matches every slot line the client writes', () => {
    for (const ordinal of jsOrdinals) {
      const line = jsPrefix + ordinal + jsSuffix;
      assert.ok(pySlotRe.test(line), `the python regex does not match the client slot line: ${line}`);
    }
  });

  it('the python regex matches the numeric slot form past the ordinal list', () => {
    const core = loadCore();
    const numeric = core.annOrdinalWord(jsOrdinals.length + 1);
    assert.equal(numeric, '13th', 'the client numbers past the ordinal list');
    const line = jsPrefix + numeric + jsSuffix;
    assert.ok(pySlotRe.test(line), `the python regex does not match the numeric slot line: ${line}`);
  });

  it('the python regex does not match a line that is not a voice slot', () => {
    assert.equal(pySlotRe.test(`${jsPrefix}something else`), false);
    assert.equal(pySlotRe.test('On "a quote": a comment'), false);
    assert.equal(pySlotRe.test(`${jsPrefix}first${jsSuffix} extra`), false);
  });

  it('matches the slot lines of the reply text the real client builds', () => {
    const core = loadCore();
    const reply = core.buildAnnotationReplyText([
      { quote: 'first quote', comment: 'fix this', voiceSecs: 3, createdAt: 1 },
      { quote: 'second quote', comment: 'and this', voiceSecs: 4, createdAt: 2 },
    ], '');
    const slotLines = reply.split('\n').filter((line) => line.startsWith(jsPrefix));
    assert.equal(slotLines.length, 2, 'the client must write one slot line per voice annotation');
    assert.deepEqual(slotLines, [
      `${jsPrefix}first${jsSuffix}`,
      `${jsPrefix}second${jsSuffix}`,
    ]);
    for (const line of slotLines) {
      assert.ok(pySlotRe.test(line), `the python regex does not match a real client slot line: ${line}`);
    }
  });
});
