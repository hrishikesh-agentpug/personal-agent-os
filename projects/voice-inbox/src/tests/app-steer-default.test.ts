/**
 * WP-4 (2026-10-05 pwa-continuation-and-batch-semantics spec §3.1) - the
 * app's DEFAULT steer mode flips interrupt -> queue.
 *
 * The 2026-10-05 incident's task.cancelled{redirected_by} rode the app's
 * default: replySteerMode stamped 'interrupt' on every reply into a live
 * conversation, so an ordinary follow-up ("Also what is 44 ABC?") cancelled
 * in-flight work. The operator decision (AI-415): a default NEVER cancels -
 * explicit "Redirect now" in the sheet stays the only interrupt arm.
 *
 * REAL functions sliced from public/app.js (the steer-queue-ui idiom: execute
 * the REAL source, never a hand copy) plus source-level pins for the wiring
 * the slice cannot reach. RED ON HEAD by construction - this file is the
 * wave's primary can-fail witness: on the pre-flip tree every default arm
 * below fails (replySteerMode returned 'interrupt', the sheets hardcoded it).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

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

/** The REAL isTerminal + its REAL state list, so the slice runs unpinned. */
const TERMINAL_STATES = /const TERMINAL_STATES = \[([^\]]*)\]/.exec(APP_SRC)?.[1];
assert.ok(TERMINAL_STATES, 'TERMINAL_STATES not found in public/app.js');
const terminalStates: string[] = JSON.parse(
  '[' + TERMINAL_STATES.replace(/'/g, '"') + ']'
) as string[];

function loadReplySteerMode(): (conv: { state: string } | null | undefined) => string | undefined {
  const factory = new Function(
    'TERMINAL_STATES', 'isTerminal',
    sliceFn(APP_SRC, 'replySteerMode') + '\n; return { replySteerMode };'
  );
  const isTerminal = (s: string) => terminalStates.includes(s);
  return (factory(terminalStates, isTerminal) as {
    replySteerMode: (c: { state: string } | null | undefined) => string | undefined;
  }).replySteerMode;
}

describe('WP-4 - the app default steer mode never cancels (queue-era WP-4; auto since 2026-10-19)', () => {
  it('replySteerMode returns "auto" for a live conversation (the client did not pick; the brain decides)', () => {
    const f = loadReplySteerMode();
    // Live conversation states - including awaiting_input (F14: an ANSWER is
    // never a steer, but its wire mode still comes from replySteerMode).
    // 2026-10-19 (routing-brain-owns-dispatch): the default word is 'auto' —
    // the drain's steer ask settles queue vs interrupt per entry.
    for (const state of ['running', 'routed', 'received', 'transcribing', 'awaiting_input']) {
      assert.equal(f({ state }), 'auto', `a ${state} conversation leaves the mode to the brain by default`);
    }
  });

  it('replySteerMode returns undefined for a finished or absent conversation (ordinary follow-up)', () => {
    const f = loadReplySteerMode();
    for (const state of terminalStates) {
      assert.equal(f({ state }), undefined, `a ${state} conversation takes an ordinary follow-up`);
    }
    assert.equal(f(null), undefined);
    assert.equal(f(undefined), undefined);
  });

  it('the sheets still send the CHOSEN mode - the explicit-interrupt channel survives', () => {
    // The composer (2026-10-24 unified composer: openTextSheet -> openComposer)
    // sends the operator's chip pick ahead of the send-time default. The steer
    // chip writes holder.steer + steerPicked=true (composerSteerChip); the send
    // path honours a pick over the live re-derivation. If the flip ever ate
    // the explicit arm this pin dies.
    const sheet = sliceFn(APP_SRC, 'openComposer');
    const chip = sliceFn(APP_SRC, 'composerSteerChip');
    assert.match(chip, /holder\.steerPicked = true/,
      'the steer chip must mark an operator pick (composerSteerChip)');
    assert.match(sheet, /steer = composer\.steerPicked \? composer\.steer : replySteerMode\(live\)/,
      'openComposer must send the operator\'s chosen mode, never a default');
    // The voice path rides the same composer send — no second arm exists, so
    // the one pick gate covers text and audio replies alike.
  });

  it('both sheet initializers follow replySteerMode - no hardcoded interrupt preselect remains', () => {
    // On HEAD openTextSheet initialized { mode: 'interrupt' } and beginCapture
    // stamped steer:'interrupt' - editing replySteerMode alone left BOTH main
    // sheet paths interrupting. The inits must derive from the default so one
    // flip moves every path. The composer (openComposer) is now the ONE init:
    // the text and the voice reply entry points all funnel through it.
    const sheet = sliceFn(APP_SRC, 'openComposer');
    assert.ok(!/mode: 'interrupt'/.test(sheet),
      'openComposer must not hardcode an interrupt preselect');
    assert.match(sheet, /steer: steerable \? \(o\.steer \|\| replySteerMode\(o\.conv\)\) : undefined/,
      'openComposer preselects the default (o.steer IS replySteerMode(conv) at every call site)');
    // The live take seeds its steer snapshot from the composer's resolved
    // mode — the same replySteerMode default, never a literal.
    assert.match(sheet, /state\.capture = \{[\s\S]*?steer: composer\.steer/,
      'startTake must seed state.capture.steer from the composer default');
    // The two capture entry points (footer mic tap, "Record again") pass
    // replySteerMode(conv) — and no interrupt literal — into the composer.
    for (const entry of ['wireCaptureGesture', 'startReplyCapture']) {
      const e = sliceFn(APP_SRC, entry);
      assert.ok(!/'interrupt'/.test(e),
        `${entry} must not hardcode an interrupt steer`);
      assert.match(e, /steer: conv \? replySteerMode\(conv\) : undefined/,
        `${entry} stamps the shared default for a reply capture`);
    }
  });
});
