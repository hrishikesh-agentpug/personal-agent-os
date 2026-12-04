/**
 * Answer annotations — source pins on public/app.js + public/styles.css
 * (WP3 annotation UI + WP4 submission, 2026-10-17 annotate wave).
 *
 * The behavioural half of the annotation feature lives in annotate-core.js and
 * is covered by annotate-core.test.ts plus the WP3 slice gate. This file pins
 * the WIRING in app.js against regression, in the comparison-renderer
 * source-pin idiom: read the shell asset as text, assert the exact lines that
 * make the feature work are present, in order, and that the stylesheet
 * invariants the theme doctrine requires still hold.
 *
 * Pinned here:
 *   - renderTurnContent builds .turn-assistant and wires marks on EVERY render.
 *   - wireAnswerAnnotations' exclusion selector and the block-tap selection
 *     guard.
 *   - the boot registration is typeof-document-guarded (whole-app vm sandboxes
 *     stub window WITHOUT document — the guarded-init rule).
 *   - styles.css: .chip-flash stays the LAST rule (theme-icons T4c invariant),
 *     .ann-mark uses the accent-mark token, and the new ann-* section carries
 *     no colour literals (colours live ONLY in the token blocks).
 *   - submitAnnotationReply recomputes the steer mode (never hardcodes a
 *     'queue'/'interrupt' literal — the steer-default pin family) and clears
 *     drafts/blobs ONLY after createTask succeeds (failure keeps everything).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const STYLES_SRC = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');

/** A top-level `function <name>(` (or `async function`) through the first column-0 `}`. */
function sliceFn(src: string, name: string): string {
  const plain = src.indexOf(`\nfunction ${name}(`);
  const asyncAt = src.indexOf(`\nasync function ${name}(`);
  const at = plain !== -1 ? plain : asyncAt;
  assert.notEqual(at, -1, `function ${name} not found in source`);
  const end = src.indexOf('\n}', at + 1);
  assert.notEqual(end, -1, `function ${name} has no closing brace`);
  return src.slice(at + 1, end + 2);
}

describe('answer annotations: renderTurnContent wiring (WP3)', () => {
  const turn = sliceFn(APP_SRC, 'renderTurnContent');

  it('builds .turn-assistant into a variable, wires annotations and marks, then pushes', () => {
    const assistantAt = turn.indexOf(`const assistant = h('div', { class: 'turn-assistant' }, ...answerParts);`);
    const wireAt = turn.indexOf('wireAnswerAnnotations(task, conv, assistant);');
    const marksAt = turn.indexOf('applyAnswerMarks(task, assistant);');
    const pushAt = turn.indexOf('nodes.push(assistant);');
    assert.notEqual(assistantAt, -1, 'the .turn-assistant container must be built into a named variable');
    assert.notEqual(wireAt, -1, 'renderTurnContent must call wireAnswerAnnotations(task, conv, assistant)');
    assert.notEqual(marksAt, -1, 'renderTurnContent must call applyAnswerMarks(task, assistant)');
    assert.notEqual(pushAt, -1, 'the wired container must be the node that is pushed');
    assert.ok(assistantAt < wireAt && wireAt < marksAt && marksAt < pushAt,
      'order must be: build container -> wire annotations -> apply marks -> push');
  });

  it('wiring runs on EVERY render (the 4 s poll rebuilds the container), not once at boot', () => {
    // The wiring sits inside renderTurnContent itself — a boot-only wiring
    // would leave stale marks after the poll re-render. Assert the calls are
    // INSIDE the per-render function, not merely somewhere in the file.
    assert.ok(turn.includes('wireAnswerAnnotations(task, conv, assistant);'),
      'wireAnswerAnnotations must be reached from renderTurnContent');
    assert.ok(turn.includes('applyAnswerMarks(task, assistant);'),
      'applyAnswerMarks must be reached from renderTurnContent');
  });
});

describe('answer annotations: wireAnswerAnnotations guards (WP3)', () => {
  const wire = sliceFn(APP_SRC, 'wireAnswerAnnotations');

  it('the exclusion selector covers actions, chips and iframes', () => {
    assert.ok(wire.includes(`'a, button, .chip, .act-row, .cmp-act, .suggest-chips, .answer-provenance, .answer-routing, iframe'`),
      'the closest() exclusion selector must keep a, button, .chip, .act-row … and iframe outside annotation taps');
  });

  it('a block tap with a live text selection returns early (the selection chip owns it)', () => {
    const selAt = wire.indexOf('const sel = window.getSelection ? window.getSelection() : null;');
    const guardAt = wire.indexOf('if (sel && !sel.isCollapsed) return;');
    assert.notEqual(selAt, -1, 'the listener must read the selection defensively');
    assert.notEqual(guardAt, -1, 'a non-collapsed selection must return early — no block-tap comment over a drag-select');
    assert.ok(selAt < guardAt, 'the guard must read the selection before deciding');
  });
});

describe('answer annotations: boot registration is guarded (WP3)', () => {
  it('selectionchange + the draft sweep arm only where a real document exists', () => {
    assert.match(APP_SRC, /if \(typeof document !== 'undefined'\) \{\n\s*document\.addEventListener\('selectionchange', onSelectionChanged\);\n\s*if \(typeof sweepAnnDrafts === 'function'\) sweepAnnDrafts\(\);\n\s*\}/,
      'boot must register selectionchange and sweepAnnDrafts() inside the typeof-document guard (whole-app vm sandboxes stub window without document)');
  });
});

describe('answer annotations: styles.css invariants (WP3)', () => {
  it('.ann-mark highlights through the accent-mark token, never a literal', () => {
    const at = STYLES_SRC.indexOf('.ann-mark {');
    assert.notEqual(at, -1, '.ann-mark rule missing');
    const block = STYLES_SRC.slice(at, STYLES_SRC.indexOf('}', at));
    assert.ok(block.includes('background: var(--accent-mark);'),
      '.ann-mark must take var(--accent-mark) — colours live only in the token blocks');
  });

  it('the ann-* section carries no colour literals', () => {
    const start = STYLES_SRC.indexOf('/* --- Answer annotations (highlight-to-comment)');
    const end = STYLES_SRC.indexOf('/* Section-chip scroll flash');
    assert.notEqual(start, -1, 'the ann section banner is missing');
    assert.notEqual(end, -1, 'the chip-flash banner is missing');
    assert.ok(start < end, 'the ann section must sit before .chip-flash');
    const section = STYLES_SRC.slice(start, end);
    assert.equal(/#[0-9a-fA-F]{3,8}/.test(section), false, 'no hex colour literals in the ann section');
    assert.equal(/\b(rgba?|hsla?)\(/.test(section), false, 'no rgb/hsl colour literals in the ann section');
  });

  it('.chip-flash is STILL the last rule in the file (theme-icons T4c invariant)', () => {
    const at = STYLES_SRC.indexOf('.chip-flash {');
    assert.notEqual(at, -1, '.chip-flash rule missing');
    assert.ok(STYLES_SRC.slice(at, STYLES_SRC.indexOf('}', at)).includes('background-color: var(--accent-tint-hover);'),
      '.chip-flash tints through the token');
    const tail = STYLES_SRC.slice(STYLES_SRC.indexOf('}', at) + 1);
    assert.equal(/[\w.\-#@][^{]*\{/.test(tail), false,
      'no rule may follow .chip-flash — it must stay LAST to win the source-order cascade');
  });
});

describe('answer annotations: submitAnnotationReply (WP4)', () => {
  const submit = sliceFn(APP_SRC, 'submitAnnotationReply');

  it('recomputes the steer mode at send time from the LIVE conversation, never the captured copy', () => {
    assert.ok(submit.includes('replySteerMode(live)'),
      'the reply steer mode must be recomputed at SEND time from the live state.conversation copy');
    assert.ok(submit.includes('const live = (state.conversation && state.conversation.conversation_id === conv.conversation_id) ? state.conversation : conv;'),
      'send resolves state.conversation when its conversation_id matches, else the captured conv');
    assert.ok(submit.includes('continuesTaskId: live.latest_task_id'),
      'continuesTaskId must come from the live conversation');
    assert.equal(submit.includes("'queue'"), false, "no 'queue' literal — the default-steer pin family");
    assert.equal(submit.includes("'interrupt'"), false, "no 'interrupt' literal — the default-steer pin family");
  });

  it('drafts and blobs clear ONLY after createTask succeeds (failure keeps everything)', () => {
    const createAt = submit.indexOf('await createTask(');
    const clearAt = submit.indexOf('writeAnnDraft(t.task_id, []);');
    // Anchor on the CREATE catch specifically — the stitch try/catch above it
    // is a bare `} catch {` and must not satisfy this pin.
    const catchAt = submit.indexOf('} catch (e) {');
    assert.notEqual(createAt, -1, 'the send must ride createTask');
    assert.notEqual(clearAt, -1, 'the success path must clear the drafts');
    assert.notEqual(catchAt, -1, 'a failure path must exist');
    assert.ok(createAt < clearAt && clearAt < catchAt,
      'order must be: createTask -> clear drafts/blobs -> catch — a failed send keeps every annotation');
    const catchBody = submit.slice(catchAt);
    assert.equal(catchBody.includes('writeAnnDraft'), false, 'the catch path must not clear drafts');
    assert.equal(catchBody.includes('annAudioBlobs'), false, 'the catch path must not drop recorded blobs');
  });
});

// Fix pass 2026-10-17 (verifier finding F2): a recorded blob lives only in
// page memory, so a reload between record and send leaves the draft's
// voiceSecs with no audio anywhere — the composed text must never promise a
// recording the stitch will not carry (one 🎙 line ↔ one transcript).
describe('answer annotations: the send-set strips reload-lost voice notes (F2)', () => {
  // Behavioral: eval the real annSendSet slice against a hand-built blob map.
  const build = new Function('annAudioBlobs', sliceFn(APP_SRC, 'annSendSet') + '\nreturn annSendSet;');
  function make(blobs: string[]) {
    const m = new Map();
    for (const id of blobs) m.set(id, { size: 1 });
    return build(m) as (anns: Array<Record<string, unknown>>) => { anns: Array<Record<string, unknown>>; lost: number };
  }

  it('strips voiceSecs only from annotations whose blob is not in page memory', () => {
    const annSendSet = make(['a1']);
    const out = annSendSet([
      { id: 'a1', voiceSecs: 12, comment: 'kept' },
      { id: 'a2', voiceSecs: 7, comment: 'reloaded away' },
      { id: 'a3', comment: 'text only' },
    ]);
    assert.equal(out.lost, 1, 'exactly the blob-less voice annotation counts as lost');
    assert.equal(out.anns[0].voiceSecs, 12, 'an on-device recording keeps its voiceSecs');
    assert.equal(out.anns[1].voiceSecs, undefined,
      'the reload-dropped recording must not compose an 🎙 line — no phantom promise');
    assert.equal(out.anns[1].comment, 'reloaded away', 'the typed comment still sends');
    assert.equal(out.anns[2].voiceSecs, undefined, 'a text-only annotation is untouched');
  });

  it('every voiceSecs strips when NO blob survived (the mutant discriminator)', () => {
    const annSendSet = make([]);
    const out = annSendSet([{ id: 'x', voiceSecs: 5, comment: 'c' }]);
    assert.equal(out.lost, 1);
    assert.equal(out.anns[0].voiceSecs, undefined,
      'voiceSecs kept without a blob is the phantom-🎙 defect F2 fixes — this assert goes red on that mutant');
  });

  it('all three consumers ride the send-set (preview, send, sheet-open honesty)', () => {
    const sheet = sliceFn(APP_SRC, 'openAnnotationReviewSheet');
    const submit = sliceFn(APP_SRC, 'submitAnnotationReply');
    const comment = sliceFn(APP_SRC, 'openAnnotationSheet');
    assert.ok(sheet.includes('const sendSet = annSendSet(allAnns);')
      && sheet.includes('buildAnnotationReplyText(sendSet.anns, '),
      'the review-sheet preview must compose from the send-set, never the raw drafts');
    assert.ok(submit.includes('const sendSet = annSendSet(anns);')
      && submit.includes('buildAnnotationReplyText(sendSet.anns, '),
      'the send path must compose from the send-set');
    assert.ok(submit.includes('if (sendSet.lost) annLostVoiceNotice();'),
      'a send with lost recordings says so honestly, once per attempt');
    assert.ok(comment.includes('if (ann.voiceSecs && !annAudioBlobs.has(ann.id)) annLostVoiceNotice();'),
      'the comment sheet opens on a blob-less voice draft with the same honesty');
  });
});

// Fix pass 2026-10-17 (verifier finding F5): the mark wraps the occurrence
// findQuoteRange disambiguated, not the block's first match.
describe('answer annotations: the mark wraps the disambiguated occurrence (F5)', () => {
  it('applyAnswerMarks passes findQuoteRange offsets (and the quote) to annWrapQuote', () => {
    const apply = sliceFn(APP_SRC, 'applyAnswerMarks');
    assert.ok(apply.includes('annWrapQuote(block.el, at.start, at.end, block.text, ann.quote, ann.id);'),
      'the wrap must use the disambiguated normalized offsets and stamp the annotation id, not re-search for the first occurrence');
    const wrap = sliceFn(APP_SRC, 'annWrapQuote');
    assert.equal(wrap.includes('re.exec'), false,
      'no first-occurrence regex re-search — offsets map through the normalized text');
  });
});
