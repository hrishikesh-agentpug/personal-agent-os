/**
 * annotate-core.js tests (2026-10-17 annotation wave): public/annotate-core.js
 * is a DOM-free classic script (no modules, no classes) evaluated whole with
 * the DOM globals shadowed to undefined — the answer-shapes.test.ts idiom.
 * The draft-store tests inject a fresh localStorage stub per test; the stitch
 * tests inject a fake `decoder` so no AudioContext is needed. Everything here
 * drives REAL producer output: the WAV blob stitchAnnotationsToWav returns is
 * parsed back byte-by-byte, never re-measured with the encoder under test.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

// --- localStorage stub ------------------------------------------------------

function makeStorage(entries: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(entries));
  return {
    getItem(k: string) { return map.has(k) ? (map.get(k) as string) : null; },
    setItem(k: string, v: string) { map.set(k, String(v)); },
    removeItem(k: string) { map.delete(k); },
    get length() { return map.size; },
    key(i: number) {
      const ks = Array.from(map.keys());
      return i < ks.length ? ks[i] : null;
    },
  };
}

// --- loader -----------------------------------------------------------------

const EXPORTED = [
  'normalizeAnnText', 'findQuoteRange', 'clampAnnQuote', 'annOrdinalWord',
  'buildAnnotationReplyText', 'estimateWavBytes', 'mixdownToMonoPcm',
  'encodeWavPcm', 'stitchAnnotationsToWav', 'annDraftKey', 'readAnnDraft',
  'writeAnnDraft', 'sweepAnnDrafts',
];

function loadCore(storage?: unknown): Record<string, any> {
  const src = readFileSync(join(PKG_ROOT, 'public', 'annotate-core.js'), 'utf8');
  const factory = new Function(
    'document', 'window', 'localStorage',
    src + '\n; return { ' + EXPORTED.join(', ') + ' };'
  );
  return factory(undefined, undefined, storage);
}

// --- WAV helpers -------------------------------------------------------------

/** Parse a 44-byte-header PCM WAV back into its fields + Int16 samples. */
function parseWav(buffer: ArrayBuffer) {
  const v = new DataView(buffer);
  const str = (off: number, len: number) => {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(v.getUint8(off + i));
    return s;
  };
  const dataSize = v.getUint32(40, true);
  const samples: number[] = [];
  for (let i = 0; i < dataSize / 2; i++) samples.push(v.getInt16(44 + i * 2, true));
  return {
    riff: str(0, 4), fileSize: v.getUint32(4, true), wave: str(8, 4),
    fmtId: str(12, 4), fmtSize: v.getUint32(16, true), pcm: v.getUint16(20, true),
    channels: v.getUint16(22, true), sampleRate: v.getUint32(24, true),
    byteRate: v.getUint32(28, true), blockAlign: v.getUint16(32, true),
    bits: v.getUint16(34, true), dataId: str(36, 4), dataSize,
    samples,
  };
}

/** Fake 16 kHz mono AudioBuffer-like — the shape stitchAnnotationsToWav consumes. */
function mono16k(samples: number[]) {
  const data = new Float32Array(samples);
  return {
    numberOfChannels: 1, sampleRate: 16000, length: samples.length,
    getChannelData: () => data,
  };
}

// Int16 encodings of the stitch fixtures (encodeWavPcm: v<0 ? v*0x8000 : v*0x7FFF, Math.round).
const A_SAMPLES = [0.5, 0.25, -0.25];   // → [16384, 8192, -8192]
const B_SAMPLES = [-0.5, 1, -1];        // → [-16384, 32767, -32768]
const A_INT16 = [16384, 8192, -8192];
const B_INT16 = [-16384, 32767, -32768];

// --- loader purity -----------------------------------------------------------

describe('annotate-core loader', () => {
  it('exposes every consumed helper as a function with DOM globals undefined', () => {
    const core = loadCore();
    for (const name of EXPORTED) {
      assert.equal(typeof core[name], 'function', `${name} must be a function`);
    }
  });
});

// --- encodeWavPcm ------------------------------------------------------------

describe('encodeWavPcm: RIFF/WAV header + samples', () => {
  it('writes the standard 44-byte header and round-trips the Int16 samples', () => {
    const core = loadCore();
    const buf = core.encodeWavPcm([0.5, -0.5, 1, -1], 16000);
    assert.ok(buf instanceof ArrayBuffer);
    const w = parseWav(buf);
    assert.equal(w.riff, 'RIFF');
    assert.equal(w.fileSize, 44); // 36 + dataLen(8)
    assert.equal(w.wave, 'WAVE');
    assert.equal(w.fmtId, 'fmt ');
    assert.equal(w.fmtSize, 16);
    assert.equal(w.pcm, 1); // PCM
    assert.equal(w.channels, 1);
    assert.equal(w.sampleRate, 16000);
    assert.equal(w.byteRate, 32000); // 16000 * 2
    assert.equal(w.blockAlign, 2);
    assert.equal(w.bits, 16);
    assert.equal(w.dataId, 'data');
    assert.equal(w.dataSize, 8);
    assert.deepEqual(w.samples, [16384, -16384, 32767, -32768]);
  });

  it('appends a RIFF cue chunk with one point per voice slot when offsets are given', () => {
    const core = loadCore();
    const buf = core.encodeWavPcm([0.5, -0.5], 16000, [0, 2]);
    const v = new DataView(buf as ArrayBuffer);
    const str = (off: number) => {
      let s = '';
      for (let i = 0; i < 4; i++) s += String.fromCharCode(v.getUint8(off + i));
      return s;
    };
    // dataLen 4: 44-byte header + data + 12-byte cue header + 2 × 24-byte points.
    assert.equal(buf.byteLength, 44 + 4 + 12 + 48);
    assert.equal(v.getUint32(4, true), 36 + 4 + 12 + 48, 'RIFF size covers the cue chunk');
    assert.equal(str(48), 'cue ', 'the cue chunk follows the data bytes');
    assert.equal(v.getUint32(52, true), 4 + 48, 'cue chunk size = 4 + 24 × N');
    assert.equal(v.getUint32(56, true), 2, 'two cue points');
    assert.equal(v.getUint32(60, true), 1, 'dwName of point 1');
    assert.equal(v.getUint32(64, true), 0, 'dwPosition of point 1');
    assert.equal(str(68), 'data');
    assert.equal(v.getUint32(80, true), 0, 'dwSampleOffset of point 1');
    assert.equal(v.getUint32(84, true), 2, 'dwName of point 2');
    assert.equal(v.getUint32(88, true), 2, 'dwPosition of point 2');
    assert.equal(str(92), 'data');
    assert.equal(v.getUint32(104, true), 2, 'dwSampleOffset of point 2');
  });

  it('emits byte-identical output without cue offsets', () => {
    const core = loadCore();
    const plain = new Uint8Array(core.encodeWavPcm([0.5, -0.5], 16000));
    assert.equal(plain.byteLength, 48);
    assert.equal(new DataView(plain.buffer).getUint32(4, true), 36 + 4);
  });
});

// --- mixdownToMonoPcm --------------------------------------------------------

describe('mixdownToMonoPcm', () => {
  it('averages a stereo buffer-like channel-wise', () => {
    const core = loadCore();
    const stereo = {
      numberOfChannels: 2, length: 3,
      getChannelData: (ch: number) =>
        ch === 0 ? new Float32Array([1, 0, -1]) : new Float32Array([0.5, 0.5, 0.5]),
    };
    const out = core.mixdownToMonoPcm(stereo);
    assert.ok(out instanceof Float32Array);
    assert.equal(out.length, 3);
    assert.deepEqual(Array.from(out), [0.75, 0.25, -0.25]);
  });

  it('passes a mono buffer through unchanged', () => {
    const core = loadCore();
    const mono = mono16k([0.25, -0.75, 1, 0]);
    const out = core.mixdownToMonoPcm(mono);
    assert.deepEqual(Array.from(out), [0.25, -0.75, 1, 0]);
  });
});

// --- stitchAnnotationsToWav (decoder injection) ------------------------------

describe('stitchAnnotationsToWav: chunk order via injected decoder', () => {
  it('concatenates decode results in blob-array order (A then B)', async () => {
    const core = loadCore();
    const bufA = mono16k(A_SAMPLES);
    const bufB = mono16k(B_SAMPLES);
    const blobA = new Blob(['a']);
    const blobB = new Blob(['b']);
    const decoder = async (b: unknown) => (b === blobA ? bufA : bufB);

    const res = await core.stitchAnnotationsToWav([blobA, blobB], decoder);
    assert.ok(res, 'stitch must return a result for non-empty input');
    const w = parseWav(await res.blob.arrayBuffer());
    assert.equal(w.sampleRate, 16000);
    assert.equal(w.channels, 1);
    assert.deepEqual(w.samples, [...A_INT16, ...B_INT16]);
    assert.equal(res.secs, 6 / 16000);
    assert.deepEqual(res.cues, [0, 3], 'one cue point per chunk start (cumulative samples)');
  });

  // Mutant direction, run in the same test: a producer that reversed the
  // chunk order must NOT satisfy the [A,B] expectation.
  it('reversed input ([B,A]) does NOT produce the [A,B] expectation', async () => {
    const core = loadCore();
    const bufA = mono16k(A_SAMPLES);
    const bufB = mono16k(B_SAMPLES);
    const blobA = new Blob(['a']);
    const blobB = new Blob(['b']);
    const decoder = async (b: unknown) => (b === blobA ? bufA : bufB);

    const res = await core.stitchAnnotationsToWav([blobB, blobA], decoder);
    assert.ok(res);
    const w = parseWav(await res.blob.arrayBuffer());
    assert.notDeepEqual(w.samples, [...A_INT16, ...B_INT16]);
    assert.deepEqual(w.samples, [...B_INT16, ...A_INT16]);
  });

  it('returns null for an empty blob list', async () => {
    const core = loadCore();
    assert.equal(await core.stitchAnnotationsToWav([], async () => mono16k([0])), null);
  });
});

// --- buildAnnotationReplyText ------------------------------------------------

describe('buildAnnotationReplyText', () => {
  it('returns "" for an empty annotation list', () => {
    const core = loadCore();
    assert.equal(core.buildAnnotationReplyText([], 'label'), '');
    assert.equal(core.buildAnnotationReplyText(null, 'label'), '');
  });

  const HEADER_ONE = 'Please address each of my comments below. Each one sits under the passage of your answer it is about; revise that answer wherever a comment asks for a change.';
  const HEADER_MANY = 'Please address each of my comments below. Each one sits under the passage it is about, from your earlier answers; revise those answers wherever a comment asks for a change.';

  it('renders createdAt order, comment-only and voice lines, voice-only ordinals', () => {
    const core = loadCore();
    const anns = [
      { quote: 'second thought', comment: 'louder here', voiceSecs: 3, createdAt: 200 },
      { quote: 'first thought', comment: 'fix this', createdAt: 100 },
      { quote: 'third thought', voiceSecs: 8, createdAt: 300 },
    ];
    const out = core.buildAnnotationReplyText(anns, 'Trade plan');
    assert.equal(
      out,
      HEADER_ONE + '\n\n' +
      'On "first thought": fix this\n\n' +
      'On "second thought": louder here\n' +
      '🎙 your first recording\n\n' +
      'On "third thought":\n' +
      '🎙 your second recording'
    );
  });

  it('uses the one-answer header for one task and MANY for annotations spanning tasks', () => {
    const core = loadCore();
    const one = core.buildAnnotationReplyText([{ quote: 'q', taskId: 't1', createdAt: 1 }], '');
    assert.ok(one.startsWith(HEADER_ONE + '\n\nOn "q":'), 'one task → the single-answer header');
    const many = core.buildAnnotationReplyText([
      { quote: 'q1', taskId: 't1', createdAt: 1 },
      { quote: 'q2', taskId: 't2', createdAt: 2 },
    ], '');
    assert.ok(many.startsWith(HEADER_MANY + '\n\nOn "q1":'), 'two tasks → the earlier-answers header');
    // answerLabel is accepted for compatibility and ignored.
    assert.equal(core.buildAnnotationReplyText([{ quote: 'q', taskId: 't1', createdAt: 1 }], 'Trade plan'),
      one);
  });

  it('names the stored before-context when the same clamped quote repeats', () => {
    const core = loadCore();
    const out = core.buildAnnotationReplyText([
      { quote: 'last drawn remuneration', before: '', createdAt: 1 },
      { quote: 'last drawn remuneration', before: 'CTC breakdown: ', createdAt: 2 },
    ], '');
    assert.ok(out.includes('On "last drawn remuneration":\n'), 'the context-free occurrence stays plain');
    assert.ok(out.includes('On "last drawn remuneration" (after "CTC breakdown:"):'),
      'a repeated quote carries its stored before-context');
  });

  it('clamps a long quote to 160 chars + ellipsis', () => {
    const core = loadCore();
    const out = core.buildAnnotationReplyText([{ quote: 'a'.repeat(200), createdAt: 1 }], '');
    // No space in the quote → the cut stays at exactly 160 chars.
    assert.equal(out, HEADER_ONE + '\n\nOn "' + 'a'.repeat(160) + '…":');
  });
});

// --- findQuoteRange ----------------------------------------------------------

describe('findQuoteRange', () => {
  const core = loadCore();

  it('finds a unique match and returns offsets into that block', () => {
    const r = core.findQuoteRange([{ index: 0, text: 'hello world' }], 'world', '', '', -1);
    assert.deepEqual(r, { blockIndex: 0, start: 6, end: 11 });
  });

  it('disambiguates a repeated quote via BEFORE context (picks the 2nd occurrence)', () => {
    const blocks = [{ index: 0, text: 'alpha beta gamma beta delta' }];
    // Ignoring context would pick the earliest occurrence (start 6); the
    // stored context must win and select the one after "gamma".
    const r = core.findQuoteRange(blocks, 'beta', 'gamma', '', -1);
    assert.deepEqual(r, { blockIndex: 0, start: 17, end: 21 });
  });

  it('disambiguates a repeated quote via AFTER context (picks the 2nd occurrence)', () => {
    const blocks = [{ index: 0, text: 'one beta, two beta, three' }];
    // Earliest occurrence is followed by ", two"; the stored after-context
    // ", three" must select the second (start 14, not 4).
    const r = core.findQuoteRange(blocks, 'beta', '', ', three', -1);
    assert.deepEqual(r, { blockIndex: 0, start: 14, end: 18 });
  });

  it('prefers the annotated block when the same quote appears in two blocks', () => {
    const blocks = [
      { index: 0, text: 'alpha target gamma' },
      { index: 1, text: 'delta target epsilon' },
    ];
    const r = core.findQuoteRange(blocks, 'target', '', '', 1);
    assert.deepEqual(r, { blockIndex: 1, start: 6, end: 12 });
    // No block hint → lowest blockIndex wins.
    const r0 = core.findQuoteRange(blocks, 'target', '', '', -1);
    assert.deepEqual(r0, { blockIndex: 0, start: 6, end: 12 });
  });

  it('returns null for a quote whose text spans a block boundary', () => {
    // Blocks join with '\n' after normalization and a normalized quote never
    // contains '\n', so a cross-block selection can never match — pinned
    // contract from the annotate-core.js header comment.
    const blocks = [
      { index: 0, text: 'the answer ends here' },
      { index: 1, text: 'with a summary' },
    ];
    assert.equal(core.findQuoteRange(blocks, 'ends here with a summary', '', '', -1), null);
  });

  it('returns null for an orphan quote', () => {
    assert.equal(core.findQuoteRange([{ index: 0, text: 'nothing relevant' }], 'absent', '', '', -1), null);
    assert.equal(core.findQuoteRange([], 'q', '', '', -1), null);
    assert.equal(core.findQuoteRange([{ index: 0, text: 'x' }], '   ', '', '', -1), null);
  });

  it('matches whitespace-normalized text (quote newlines vs block runs)', () => {
    const blocks = [{ index: 0, text: 'value: multi\n\tspace end' }];
    const r = core.findQuoteRange(blocks, 'multi\nspace', '', '', -1);
    assert.deepEqual(r, { blockIndex: 0, start: 7, end: 18 });
  });
});

// --- draft store (localStorage stub, fresh per test) --------------------------

const TTL_MS = 2_592_000_000; // 30 days — the documented ANN_DRAFT_TTL_MS, re-derived here

describe('annotation draft store', () => {
  it('formats the draft key as vi.annotate.<taskId>', () => {
    const core = loadCore(makeStorage());
    assert.equal(core.annDraftKey('task-1'), 'vi.annotate.task-1');
  });

  it('reads a missing key as []', () => {
    const core = loadCore(makeStorage());
    assert.deepEqual(core.readAnnDraft('nope'), []);
  });

  it('reads malformed and non-array JSON as []', () => {
    const storage = makeStorage({
      'vi.annotate.bad': '{not json',
      'vi.annotate.obj': '{"a":1}',
    });
    const core = loadCore(storage);
    assert.deepEqual(core.readAnnDraft('bad'), []);
    assert.deepEqual(core.readAnnDraft('obj'), []);
  });

  it('round-trips writeAnnDraft → readAnnDraft', () => {
    const storage = makeStorage();
    const core = loadCore(storage);
    const anns = [{ id: 'a1', taskId: 't', mode: 'selection', quote: 'q', before: '', after: '', blockIndex: 0, comment: 'c', createdAt: 5 }];
    assert.equal(core.writeAnnDraft('t', anns), true);
    assert.deepEqual(core.readAnnDraft('t'), anns);
    assert.equal(JSON.parse(storage.getItem('vi.annotate.t') as string)[0].id, 'a1');
  });

  it('sweepAnnDrafts drops only prefix keys older than the TTL', () => {
    const now = 1_700_000_000_000;
    const storage = makeStorage({
      'vi.annotate.fresh': JSON.stringify([{ createdAt: now }]),
      'vi.annotate.old': JSON.stringify([{ createdAt: now - TTL_MS - 1 }]),
      'vi.annotate.boundary': JSON.stringify([{ createdAt: now - TTL_MS }]), // exactly at TTL → kept
      'vi.annotate.empty': '[]',                     // newest===0 → dropped
      'vi.annotate.junk': 'not json',                // malformed → dropped
      'vi.formset.task-9': '{"answers":{}}',         // no prefix → untouched
      'vi.annotate.mixed': JSON.stringify([{ createdAt: now - TTL_MS - 5 }, { createdAt: now }]), // newest wins → kept
    });
    const core = loadCore(storage);
    assert.equal(core.sweepAnnDrafts(now), 3);
    const remaining = ['vi.annotate.fresh', 'vi.annotate.boundary', 'vi.annotate.mixed', 'vi.formset.task-9'].sort();
    const left = ['vi.annotate.fresh', 'vi.annotate.old', 'vi.annotate.boundary', 'vi.annotate.empty', 'vi.annotate.junk', 'vi.formset.task-9', 'vi.annotate.mixed']
      .filter((k) => storage.getItem(k) !== null).sort();
    assert.deepEqual(left, remaining);
  });
});

// --- estimateWavBytes ---------------------------------------------------------

describe('estimateWavBytes', () => {
  it('computes 16000 Hz mono 16-bit bytes + the 44-byte header', () => {
    const core = loadCore();
    assert.equal(core.estimateWavBytes(0), 44);
    assert.equal(core.estimateWavBytes(1), 32044);       // 32000 + 44
    assert.equal(core.estimateWavBytes(0.5), 16044);     // ceil(16000) + 44
    assert.equal(core.estimateWavBytes(10.5), 336044);   // ceil(336000) + 44
  });
});
