'use strict';
/*
 * annotate-core.js — pure helper layer for voice-inbox PWA annotations.
 *
 * Classic script (no modules, no classes). Evaluated whole by headless tests:
 * window/document/localStorage may be undefined at load — every access to a
 * browser global happens inside a function, and localStorage reads/writes are
 * wrapped in try/catch. Consumed by public/app.js (loaded before it).
 *
 * Anchoring is by TEXT, not DOM offsets: an annotation quotes a fragment of
 * an assistant answer and stores small before/after context so the same quote
 * text occurring twice in one answer can be disambiguated.
 *
 * Annotation shape:
 *   {
 *     id: string,
 *     taskId: string,
 *     mode: 'selection' | 'block',
 *     quote: string,        // normalized quote text the operator highlighted
 *     before: string,       // normalized chars preceding the quote ('' ok)
 *     after: string,        // normalized chars following the quote ('' ok)
 *     blockIndex: number,   // render-order block the quote started in (-1 = unknown)
 *     comment?: string,     // typed comment
 *     voiceSecs?: number,   // voice-note duration in seconds (presence = has voice)
 *     createdAt: number     // epoch ms
 *   }
 *
 * Draft persistence mirrors app.js's `vi.formset.<task_id>` pattern:
 * localStorage key `vi.annotate.<task_id>` → JSON array of annotations,
 * 30-day lazy sweep, malformed JSON reads back as [].
 */

// ---- constants ----

var ANN_DRAFT_PREFIX = 'vi.annotate.';
var ANN_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
var ANN_WAV_MAX_BYTES = 94371840; // 90 MiB

// ---- text ----

/** Collapse all whitespace runs to single spaces and trim. */
function normalizeAnnText(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

// ---- anchoring ----

/**
 * Find `quote` inside the joined sequence of `blocks` ({index, text}[] in
 * DOM/render order). Everything is matched through normalizeAnnText.
 *
 * Disambiguation, first rule that resolves wins:
 *   1. occurrences whose immediately-preceding normalized chars equal
 *      `before` and immediately-following chars equal `after` (either may
 *      be '' — then that side matches trivially);
 *   2. if `before` non-empty, drop occurrences whose preceding normalized
 *      text (up to 64 chars) does not END with `before`;
 *   3. if `after` non-empty, drop occurrences whose following normalized
 *      text (up to 64 chars) does not START with `after`;
 *   4. if several remain and blockIndex >= 0, prefer occurrences whose
 *      quote span lies fully inside block blockIndex's text span;
 *   5. still several → lowest blockIndex, then earliest occurrence.
 *
 * Returns null when quote is empty or no occurrence exists at all. The
 * returned blockIndex is the block the match starts in; start/end are
 * offsets into THAT block's normalized text.
 */
function findQuoteRange(blocks, quote, before, after, blockIndex) {
  var nq = normalizeAnnText(quote);
  if (!nq || !blocks || !blocks.length) return null;
  var nb = normalizeAnnText(before || '');
  var na = normalizeAnnText(after || '');

  // Join blocks with '\n' and record each block's [start, end) span in J.
  // The normalized quote can never contain '\n', so a match never straddles
  // a block boundary.
  var J = '';
  var spans = []; // {blockIndex, start, end}
  for (var i = 0; i < blocks.length; i++) {
    var t = normalizeAnnText(blocks[i] && blocks[i].text);
    if (i > 0) J += '\n';
    var start = J.length;
    J += t;
    spans.push({ blockIndex: i, start: start, end: J.length });
  }

  // Find all occurrences of the quote in J.
  var occs = [];
  var pos = J.indexOf(nq);
  while (pos !== -1) {
    occs.push({ start: pos, end: pos + nq.length });
    pos = J.indexOf(nq, pos + 1);
  }
  if (!occs.length) return null;

  function blockOf(o) {
    for (var k = 0; k < spans.length; k++) {
      if (o.start >= spans[k].start && o.start < spans[k].end) return k;
    }
    return 0;
  }
  function fullyInside(o, bi) {
    if (bi < 0 || bi >= spans.length) return false;
    return o.start >= spans[bi].start && o.end <= spans[bi].end;
  }

  // Rule 1: exact before/after context match around each occurrence. Both
  // sides are trimmed before comparing — the whitespace at the selection
  // boundary may sit in the stored context OR in J, never reliably both.
  var prevExact = function (o) {
    if (!nb) return true;
    if (o.start - nb.length < 0) return false;
    return J.slice(o.start - nb.length, o.start).trim() === nb;
  };
  var nextExact = function (o) {
    if (!na) return true;
    return J.slice(o.end, o.end + na.length).trim() === na;
  };
  var cands = occs.filter(function (o) { return prevExact(o) && nextExact(o); });

  // Rule 2: loose prefix context (up to 64 chars, must END with `before`).
  if (!cands.length && nb) {
    var byPrev = occs.filter(function (o) {
      return J.slice(Math.max(0, o.start - 64), o.start).trim().slice(-nb.length) === nb;
    });
    if (byPrev.length) cands = byPrev;
  }
  // Rule 3: loose suffix context (up to 64 chars, must START with `after`).
  if (!cands.length && na) {
    var byNext = occs.filter(function (o) {
      return J.slice(o.end, o.end + 64).trim().slice(0, na.length) === na;
    });
    if (byNext.length) cands = byNext;
  }
  // No contextual rule resolved — the quote itself still anchors. Fall back
  // to ALL occurrences and let rules 4-5 pick.
  if (!cands.length) cands = occs;
  // Rule 4: prefer occurrences fully inside the annotated block.
  if (cands.length > 1 && typeof blockIndex === 'number' && blockIndex >= 0) {
    var inBlock = cands.filter(function (o) { return fullyInside(o, blockIndex); });
    if (inBlock.length) cands = inBlock;
  }
  // Rule 5: lowest blockIndex, then earliest occurrence.
  cands.sort(function (a, b) {
    var ba = blockOf(a), bb = blockOf(b);
    if (ba !== bb) return ba - bb;
    return a.start - b.start;
  });
  var win = cands[0];
  var bi = blockOf(win);
  return { blockIndex: bi, start: win.start - spans[bi].start, end: win.end - spans[bi].start };
}

// ---- composed reply text ----

/** Clamp a quote to 160 chars at a word boundary, appending '…' when cut. */
function clampAnnQuote(q) {
  if (q.length <= 160) return q;
  var cut = q.slice(0, 160);
  var sp = cut.lastIndexOf(' ');
  if (sp > 0) cut = cut.slice(0, sp);
  return cut + '…';
}

var ANN_ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth',
  'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth'];
var ANN_VOICE_SLOT_PREFIX = '🎙 your ';
var ANN_VOICE_SLOT_SUFFIX = ' recording';
var ANN_REPLY_HEADER_ONE = 'Please address each of my comments below. Each one sits under the passage of your answer it is about; revise that answer wherever a comment asks for a change.';
var ANN_REPLY_HEADER_MANY = 'Please address each of my comments below. Each one sits under the passage it is about, from your earlier answers; revise those answers wherever a comment asks for a change.';

function annOrdinalWord(n) { // 1-based
  if (n >= 1 && n <= ANN_ORDINALS.length) return ANN_ORDINALS[n - 1];
  return String(n) + 'th';
}

/**
 * Compose the operator's annotation reply.
 *
 * Header: ANN_REPLY_HEADER_MANY when the list spans two or more distinct
 * non-empty taskId values, otherwise ANN_REPLY_HEADER_ONE. `answerLabel` is
 * accepted for call-site compatibility and ignored.
 * Annotations render in createdAt order, blank line between blocks:
 *
 *   On "<quote>": <comment>
 *   🎙 your first recording
 *
 * When the same clamped quote appears more than once in the list, each
 * occurrence whose stored `before` context is non-empty names that context:
 *   On "<quote>" (after "<before>"): <comment>
 *
 * The ordinal counts VOICE annotations only (voiceSecs set), in order.
 * Returns '' for an empty annotation list.
 */
function buildAnnotationReplyText(anns, answerLabel) {
  if (!anns || !anns.length) return '';
  var list = anns.slice().sort(function (a, b) {
    return (a && a.createdAt || 0) - (b && b.createdAt || 0);
  });
  var taskIds = {};
  for (var ti = 0; ti < list.length; ti++) {
    var tid = list[ti] && list[ti].taskId;
    if (tid) taskIds[tid] = true;
  }
  var header = Object.keys(taskIds).length >= 2 ? ANN_REPLY_HEADER_MANY : ANN_REPLY_HEADER_ONE;
  var voiceSeen = 0;
  var blocksOut = [];
  for (var i = 0; i < list.length; i++) {
    var a = list[i] || {};
    var lines = [];
    var nquote = clampAnnQuote(normalizeAnnText(a.quote));
    var nbefore = normalizeAnnText(a.before);
    var repeated = false;
    for (var j = 0; j < list.length; j++) {
      if (j === i) continue;
      var other = list[j] || {};
      if (clampAnnQuote(normalizeAnnText(other.quote)) === nquote) { repeated = true; break; }
    }
    var head = 'On "' + nquote + '"';
    if (repeated && nbefore) head += ' (after "' + nbefore + '")';
    head += ':';
    if (a.comment && normalizeAnnText(a.comment)) {
      head += ' ' + normalizeAnnText(a.comment);
    }
    lines.push(head);
    if (a.voiceSecs != null && a.voiceSecs > 0) {
      voiceSeen++;
      lines.push(ANN_VOICE_SLOT_PREFIX + annOrdinalWord(voiceSeen) + ANN_VOICE_SLOT_SUFFIX);
    }
    blocksOut.push(lines.join('\n'));
  }
  return header + '\n\n' + blocksOut.join('\n\n');
}

// ---- WAV stitching ----

/** 16 kHz mono 16-bit PCM bytes for totalSecs, plus the 44-byte RIFF header. */
function estimateWavBytes(totalSecs) {
  return Math.ceil(16000 * 2 * totalSecs) + 44;
}

/** Average all channels of an AudioBuffer-like into one Float32Array. */
function mixdownToMonoPcm(buf) {
  var ch = buf.numberOfChannels || 1;
  var len = buf.length;
  var out = new Float32Array(len);
  if (ch === 1) {
    out.set(buf.getChannelData(0));
    return out;
  }
  for (var c = 0; c < ch; c++) {
    var data = buf.getChannelData(c);
    for (var i = 0; i < len; i++) out[i] += data[i];
  }
  for (var j = 0; j < len; j++) out[j] /= ch;
  return out;
}

/**
 * Encode Float32 samples (-1..1) as 16-bit PCM mono WAV in a 44-byte RIFF
 * container. Optional `cueOffsets` (sample offsets, one per voice segment)
 * appends a RIFF `cue ` chunk after the `data` chunk — pa's transcription
 * step slices the stitched WAV at these offsets so each note's transcript
 * lands under its own slot line. Without the argument the bytes are
 * identical to the pre-cue encoder.
 */
function encodeWavPcm(samples, sampleRate, cueOffsets) {
  var n = samples ? samples.length : 0;
  var dataLen = n * 2;
  var cueCount = Array.isArray(cueOffsets) && cueOffsets.length ? cueOffsets.length : 0;
  var extra = cueCount ? 12 + 24 * cueCount : 0;
  var buffer = new ArrayBuffer(44 + dataLen + extra);
  var view = new DataView(buffer);
  function wstr(off, s) {
    for (var i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  }
  wstr(0, 'RIFF');
  view.setUint32(4, 36 + dataLen + extra, true);
  wstr(8, 'WAVE');
  wstr(12, 'fmt ');
  view.setUint32(16, 16, true);          // fmt chunk size
  view.setUint16(20, 1, true);           // PCM
  view.setUint16(22, 1, true);           // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byteRate
  view.setUint16(32, 2, true);           // blockAlign
  view.setUint16(34, 16, true);          // bits per sample
  wstr(36, 'data');
  view.setUint32(40, dataLen, true);
  for (var i = 0; i < n; i++) {
    var v = Math.max(-1, Math.min(1, samples[i]));
    var s = Math.round(v < 0 ? v * 0x8000 : v * 0x7FFF);
    view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, s)), true);
  }
  if (cueCount) {
    var cueStart = 44 + dataLen;
    wstr(cueStart, 'cue ');
    view.setUint32(cueStart + 4, 4 + 24 * cueCount, true);
    view.setUint32(cueStart + 8, cueCount, true);
    for (var c = 0; c < cueCount; c++) {
      var at = cueStart + 12 + c * 24;
      view.setUint32(at, c + 1, true);               // dwName
      view.setUint32(at + 4, cueOffsets[c], true);   // dwPosition
      wstr(at + 8, 'data');                          // dwChunkId
      view.setUint32(at + 12, 0, true);              // dwChunkStart
      view.setUint32(at + 16, 0, true);              // dwBlockStart
      view.setUint32(at + 20, cueOffsets[c], true);  // dwSampleOffset
    }
  }
  return buffer;
}

/**
 * Decode + stitch annotation voice notes into one 16 kHz mono WAV blob.
 * `decoder(blob)` → Promise<AudioBufferLike {numberOfChannels, sampleRate,
 * length, getChannelData(ch)}> may be injected (headless tests); default uses
 * new AudioContext().decodeAudioData(arrayBuffer). Per blob: decode →
 * mixdown → resample to 16 kHz mono via OfflineAudioContext (skipped
 * gracefully when the buffer is already 16 kHz mono and no
 * OfflineAudioContext exists) → collect samples; ALL chunks concat in array
 * order; encoded at 16000 Hz with one RIFF `cue ` point per chunk start
 * (returned as `cues`, so per-slot transcripts can be spliced downstream).
 * Returns null when the result would exceed ANN_WAV_MAX_BYTES. Throws when
 * AudioContext/OfflineAudioContext is needed but unavailable (caller shows
 * an honest notice).
 */
async function stitchAnnotationsToWav(blobs, decoder) {
  if (!blobs || !blobs.length) return null;
  var decode = decoder || function (blob) {
    if (typeof AudioContext === 'undefined') {
      throw new Error('AudioContext is unavailable in this browser');
    }
    var ctx = new AudioContext();
    return blob.arrayBuffer().then(function (ab) {
      return ctx.decodeAudioData(ab);
    });
  };
  var chunks = [];
  var cues = [];
  var totalSamples = 0;
  for (var i = 0; i < blobs.length; i++) {
    var buf = await decode(blobs[i]);
    var rate = buf.sampleRate;
    var mono = (buf.numberOfChannels || 1) === 1;
    var samples;
    if (mono && rate === 16000) {
      // Already 16 kHz mono — no OfflineAudioContext needed.
      samples = new Float32Array(buf.getChannelData(0));
    } else {
      if (typeof OfflineAudioContext === 'undefined') {
        throw new Error('OfflineAudioContext is unavailable for resampling');
      }
      var dur = buf.length / rate;
      var len = Math.max(1, Math.ceil(dur * 16000));
      var offline = new OfflineAudioContext(1, len, 16000);
      var srcBuf = offline.createBuffer(buf.numberOfChannels || 1, buf.length, rate);
      for (var c = 0; c < (buf.numberOfChannels || 1); c++) {
        srcBuf.getChannelData(c).set(buf.getChannelData(c));
      }
      var src = offline.createBufferSource();
      src.buffer = srcBuf;
      src.connect(offline.destination);
      src.start(0);
      var rendered = await offline.startRendering();
      samples = new Float32Array(rendered.getChannelData(0));
    }
    cues.push(totalSamples);
    chunks.push(samples);
    totalSamples += samples.length;
  }
  var totalSecs = totalSamples / 16000;
  if (estimateWavBytes(totalSecs) + 12 + 24 * blobs.length > ANN_WAV_MAX_BYTES) return null;
  var all = new Float32Array(totalSamples);
  var off = 0;
  for (var k = 0; k < chunks.length; k++) {
    all.set(chunks[k], off);
    off += chunks[k].length;
  }
  var wav = encodeWavPcm(all, 16000, cues);
  return {
    blob: new Blob([wav], { type: 'audio/wav' }),
    secs: totalSecs,
    cues: cues
  };
}

// ---- draft store ----

/** localStorage key for one task's annotation draft. */
function annDraftKey(taskId) {
  return ANN_DRAFT_PREFIX + taskId;
}

/** Read one task's draft; malformed JSON / unavailable storage → []. */
function readAnnDraft(taskId) {
  try {
    if (typeof localStorage === 'undefined') return [];
    var raw = localStorage.getItem(annDraftKey(taskId));
    if (!raw) return [];
    var parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

/** Persist one task's draft; returns false on any storage failure. */
function writeAnnDraft(taskId, anns) {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(annDraftKey(taskId), JSON.stringify(anns || []));
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Lazy sweep: drop draft keys whose newest annotation createdAt is older
 * than ANN_DRAFT_TTL_MS. `now` (epoch ms) is injectable for tests.
 * Malformed entries are dropped too — they read back as [] anyway.
 */
function sweepAnnDrafts(now) {
  var ts = (now == null) ? Date.now() : now;
  var removed = 0;
  try {
    if (typeof localStorage === 'undefined') return removed;
    var stale = [];
    for (var i = 0; i < localStorage.length; i++) {
      var key = localStorage.key(i);
      if (!key || key.indexOf(ANN_DRAFT_PREFIX) !== 0) continue;
      var anns = null;
      try { anns = JSON.parse(localStorage.getItem(key)); } catch (e) { /* malformed */ }
      if (!Array.isArray(anns)) { stale.push(key); continue; }
      var newest = 0;
      for (var j = 0; j < anns.length; j++) {
        var ca = anns[j] && anns[j].createdAt;
        if (typeof ca === 'number' && ca > newest) newest = ca;
      }
      if (newest === 0 || newest < ts - ANN_DRAFT_TTL_MS) stale.push(key);
    }
    for (var k = 0; k < stale.length; k++) {
      localStorage.removeItem(stale[k]);
      removed++;
    }
  } catch (e) { /* storage unavailable mid-sweep — keep what we removed */ }
  return removed;
}
