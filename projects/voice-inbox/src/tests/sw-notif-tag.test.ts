/**
 * SW notification auto-dismiss — tag↔handler pair (vi-d5d46b60498a, 2026-10-27).
 *
 * The feature's whole defect was two halves that never met: the push handler
 * dropped its `tag:` (in a stale rewrite), so the notification never carried a
 * per-conversation tag, so the close-conversation message handler's
 * `notif.tag === 'pa-' + id` arm could never fire. This test pins the PAIR end
 * to end — not the two halves in isolation — by:
 *
 *   1. reading the REAL deriveNotifTag out of public/sw.js (no duplication);
 *   2. asserting the push handler actually WIRING tag: deriveNotifTag(data)
 *      into the notification options;
 *   3. asserting the message handler's match arm is
 *      `notif.tag === 'pa-' + id`;
 *   4. proving: for a push payload of conversation X, the tag assigned IS the
 *      key close-conversation matches for X — `'pa-' + X`.
 *
 * sw.js is a classic script with self.addEventListener arrows, so it is not
 * importable as a module; the tag derivation is extracted as ONE pure helper
 * and evaluated straight out of the source text the SW ships.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const SW_SRC = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');

/**
 * Extract exactly one named function from source via balanced-brace matching.
 * sliceFn cannot be used here: sw.js's only other callable units are
 * self.addEventListener(...) arrows that reference `self` and throw under
 * new Function — sliceFn would drag them (and everything after) into the slice.
 */
function extractFn(src: string, name: string): string {
  const marker = `function ${name}(`;
  const start = src.indexOf(marker);
  assert.ok(start !== -1, `${name} not found in public/sw.js`);
  let i = src.indexOf('{', start);
  assert.ok(i !== -1, `${name}: opening brace not found`);
  let depth = 1;
  i++;
  while (i < src.length && depth > 0) {
    const ch = src[i++];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  assert.ok(depth === 0, `${name}: braces not balanced`);
  return src.slice(start, i);
}

/** The close-conversation match key the message handler compares against:
 *  'pa-' + <conversationId>. Stated verbatim in the handler source. */
function closeTagKey(convId: string): string {
  return 'pa-' + convId;
}

/** Evaluate the REAL deriveNotifTag pulled from public/sw.js. */
function realDeriveNotifTag(): (data: any) => string | undefined {
  const src = extractFn(SW_SRC, 'deriveNotifTag');
  return new Function(src + '; return deriveNotifTag;')() as (data: any) => string | undefined;
}

describe('SW notification auto-dismiss — tag/key pair (vi-d5d46b60498a)', () => {
  it('the push handler wires the derived tag into showNotification options', () => {
    assert.match(
      SW_SRC,
      /tag:\s*deriveNotifTag\(data\)/,
      'push handler must assign tag: deriveNotifTag(data) in the notification options'
    );
  });

  it('the message handler matches close-conversation by notif.tag === "pa-" + id', () => {
    assert.match(
      SW_SRC,
      /notif\.tag === 'pa-' \+ id/,
      "sw.js message handler must match close-conversation via notif.tag === 'pa-' + id"
    );
  });

  it('a push payload for conversation X is tagged with the key close-conversation matches for X', () => {
    const deriveNotifTag = realDeriveNotifTag();
    const convId = 'vi-abc123';

    // Server-supplied tag path: pa/src/lib/attention.ts derivePushTag already
    // derives 'pa-' + convId from the push URL's '#c=<id>' and sends it as
    // payload.tag. The SW must PASS IT THROUGH untouched.
    const serverPayload = {
      title: 'Personal Assistant',
      body: 'Answer ready',
      tag: closeTagKey(convId),
      data: { url: './#c=' + convId },
    };
    assert.equal(
      deriveNotifTag(serverPayload), closeTagKey(convId),
      'the server-supplied tag must be the close key for this conversation'
    );

    // Fallback path (no payload.tag): recover the SAME key from data.data.url's
    // '#c=<id>' — never a timestamp.
    const fallbackPayload = {
      title: 'Personal Assistant',
      body: 'Answer ready',
      data: { url: './?view=conversation#c=' + convId },
    };
    assert.equal(
      deriveNotifTag(fallbackPayload), closeTagKey(convId),
      'the URL-derived tag must be ' + closeTagKey(convId) + ', not a timestamp'
    );
  });

  it('distinct conversations get distinct, stable tags (no timestamp collision)', () => {
    const deriveNotifTag = realDeriveNotifTag();
    const a = deriveNotifTag({ data: { url: './#c=vi-one' } });
    const b = deriveNotifTag({ data: { url: './#c=vi-two' } });
    assert.equal(a, closeTagKey('vi-one'));
    assert.equal(b, closeTagKey('vi-two'));
    assert.notEqual(a, b, 'two conversations must not share a tag');
    // Stable: same input yields same tag (a timestamp fallback would not be).
    assert.equal(deriveNotifTag({ data: { url: './#c=vi-one' } }), a);
  });

  it('a payload with no conversation id yields no tag (never a timestamp)', () => {
    const deriveNotifTag = realDeriveNotifTag();
    assert.equal(
      deriveNotifTag({ title: 'Personal Assistant', data: { url: './' } }),
      undefined,
      'no conversation id => no tag (the brief forbids a timestamp fallback)'
    );
  });
});
