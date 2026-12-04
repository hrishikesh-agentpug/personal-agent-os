/**
 * Voice with caption — the create-time request_text ternary (WP1, 2026-10-17).
 *
 * A `text` part riding WITH the `audio` part of one multipart create is the
 * operator's caption for that recording. Before this wave the handler threw it
 * away and stored the transcribing placeholder instead, so the caption only
 * existed in the server's memory for the length of one request.
 *
 * The ternary is pinned at the SOURCE level: the exact expression is extracted
 * from src/routes.ts and EVALUATED here against the captions that decide
 * between "the operator's words" and "no caption at all". A source pin alone
 * would only prove the text is present; evaluating the pinned text proves the
 * behaviour those cases name — dropping the `.trim().length > 0` guard (the
 * mutation this file exists to catch) keeps a whitespace-only caption as the
 * request text and turns the blank-caption case red.
 *
 * The python half of the contract (task_transcribe.py appending the spoken
 * words after the caption) is pinned by tests/test_task_transcribe_caption.py,
 * and the placeholder literal twin by sync-twins.test.ts.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const VOICE_PLACEHOLDER = '(voice recording)';
const ATTACHMENTS_PLACEHOLDER = '(attachments)';
const CAPTION = 'Check the plot again';

function createRequestTextExpression(): string {
  const routes = readFileSync(join(PKG_ROOT, 'src', 'routes.ts'), 'utf8');
  const expression =
    /requestText = (foundAudio[\s\S]*?ATTACHMENTS_PLACEHOLDER\);)/.exec(routes)?.[1];
  assert.ok(expression, 'create-time request_text ternary not found in src/routes.ts');
  return expression;
}

/** Runs the pinned expression the way createTaskHandler does. */
function requestTextFor(
  expression: string,
  foundAudio: boolean,
  textPart: string | undefined
): string {
  const evaluate = new Function(
    'foundAudio',
    'textPart',
    'VOICE_TRANSCRIBING_PLACEHOLDER',
    'ATTACHMENTS_PLACEHOLDER',
    `return ${expression};`
  ) as (a: boolean, b: string | undefined, c: string, d: string) => string;
  return evaluate(foundAudio, textPart, VOICE_PLACEHOLDER, ATTACHMENTS_PLACEHOLDER);
}

describe('voice with caption: create-time request_text', () => {
  it('src/routes.ts carries the caption-aware ternary (source pin)', () => {
    const expression = createRequestTextExpression();
    const normalized = expression.replace(/\s+/g, ' ');
    assert.equal(
      normalized,
      'foundAudio ? (textPart !== undefined && textPart.trim().length > 0 ? textPart ' +
        `: VOICE_TRANSCRIBING_PLACEHOLDER) : (textPart ?? ATTACHMENTS_PLACEHOLDER);`,
      'the create-time request_text ternary drifted — a caption must survive create, ' +
        'and a blank/absent text part must still fall back to the placeholder'
    );
  });

  it('keeps a typed caption riding with the audio as the request text', () => {
    const expression = createRequestTextExpression();
    assert.equal(requestTextFor(expression, true, CAPTION), CAPTION);
    assert.equal(requestTextFor(expression, false, CAPTION), CAPTION);
  });

  it('falls back to the placeholder for a blank caption or no text part at all', () => {
    const expression = createRequestTextExpression();
    assert.equal(requestTextFor(expression, true, undefined), VOICE_PLACEHOLDER);
    assert.equal(requestTextFor(expression, true, ''), VOICE_PLACEHOLDER);
    // The guard that matters: whitespace-only is not a caption.
    assert.equal(requestTextFor(expression, true, '   '), VOICE_PLACEHOLDER);
    assert.equal(requestTextFor(expression, true, '\n\t '), VOICE_PLACEHOLDER);
  });

  it('leaves the no-audio arms unchanged (typed text verbatim, files-only placeholder)', () => {
    const expression = createRequestTextExpression();
    assert.equal(requestTextFor(expression, false, undefined), ATTACHMENTS_PLACEHOLDER);
    assert.equal(requestTextFor(expression, false, CAPTION), CAPTION);
  });
});