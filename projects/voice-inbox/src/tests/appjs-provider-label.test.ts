/**
 * Source assertion for the Phase-B auth-relogin wave (2026-09-23 spec WP-2):
 * the oauth widget's trailing sentence must interpolate
 * `providerLabel(params.provider)` — the hardcoded "once Google authorization
 * completes" was a documented Phase-A gap, safe only while Google was the
 * sole provider. This wave ships the second provider, so the sentence now
 * names whichever provider the widget is for.
 *
 * The spec's matrix item allows a source-assertion test (chosen here over
 * extending answer-shapes.test.ts, which another wave owns).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const APP_JS = join(PKG_ROOT, 'public', 'app.js');

describe('oauth widget provider label (Phase B relogin wave)', () => {
  const src = readFileSync(APP_JS, 'utf8');

  it('no longer hardcodes the Google-only trailing sentence', () => {
    assert.ok(
      !src.includes('once Google authorization completes'),
      'app.js still hardcodes the Google-specific sentence — interpolate providerLabel instead'
    );
  });

  it('the oauth meta line interpolates providerLabel(params.provider)', () => {
    assert.ok(
      src.includes('providerLabel(params.provider) + \' authorization completes.\''),
      'oauth meta line must read "... once <providerLabel> authorization completes."'
    );
  });

  it('providerLabel titlecases unknown providers (claude → Claude)', () => {
    const m = /function providerLabel\(p\) \{([\s\S]*?)\n\}/.exec(src);
    assert.ok(m, 'providerLabel function not found in app.js');
    assert.ok(m![1].includes("p === 'google'"), 'google keeps its proper-cased label');
    assert.ok(m![1].includes('charAt(0).toUpperCase()'), 'unknown providers are titlecased');
  });
});

// ---
// Plain worker label (2026-11-03, brief 02-plain-live-lines): the work-log
// renderer maps a worker cli to a plain word — never a raw cli token or a
// model id. The REAL function is executed here (the answer-provenance idiom),
// so a reverted map fails this test, not just a source grep.
// ---

function plainWorkerLabelApi(): (cli: unknown) => string {
  const appSrc = readFileSync(APP_JS, 'utf8');
  const m = /function plainWorkerLabel\(cli\) \{[\s\S]*?\n\}/.exec(appSrc);
  assert.ok(m, 'plainWorkerLabel function not found in app.js');
  const factory = new Function(`${m![0]}\n; return plainWorkerLabel;`);
  return factory() as (cli: unknown) => string;
}

describe('plainWorkerLabel (brief 02, 2026-11-03)', () => {
  const fn = plainWorkerLabelApi();

  it('every known cli maps to its plain word', () => {
    assert.equal(fn('claude'), 'Claude');
    // zclaude is Z.ai's helper, not Claude (2026-11-09 operator feedback:
    // "GLM 5.3 flash is not under Claude, it is under Z-Claude").
    assert.equal(fn('zclaude'), 'Z-Claude');
    assert.equal(fn('gclaude'), 'Claude');
    assert.equal(fn('dclaude'), 'Claude');
    assert.equal(fn('agy'), 'Antigravity');
    assert.equal(fn('gemini'), 'Gemini');
    assert.equal(fn('codex'), 'Codex');
    assert.equal(fn('devin'), 'Devin');
    assert.equal(fn('opencode'), 'OpenCode');
    assert.equal(fn('kilo'), 'Kilo');
    assert.equal(fn('oclaude'), 'Local (Bonsai)');
  });

  it('an unrecognised cli token shows its own name in title case', () => {
    assert.equal(fn('kgzclaude'), 'Kgzclaude');
    assert.equal(fn('mb-a5x'), 'Mb-a5x');
    assert.equal(fn(' NewBot '), 'Newbot');
  });

  it('empty, non-string or model-id input shows "Assistant", never a raw model id', () => {
    // 2026-11-28: "A helper" is retired — every input above AND the
    // title-case tokens must never produce it again.
    for (const unknownCli of [
      'kgzclaude', 'mb-a5x', ' NewBot ',
      'glm-5.3-flash[1m]', 'glm-5.3', 'a/b', '', '  ', null, undefined, 7,
    ]) {
      assert.notEqual(fn(unknownCli as never), 'A helper', `"A helper" must never come back (cli ${JSON.stringify(unknownCli)})`);
    }
    for (const unknownCli of ['glm-5.3-flash[1m]', 'glm-5.3', 'a/b', '', '  ', null, undefined, 7]) {
      assert.equal(fn(unknownCli as never), 'Assistant', `cli ${JSON.stringify(unknownCli)} must not leak`);
    }
  });

  it('is case-insensitive on real cli tokens', () => {
    assert.equal(fn('ZClaude'), 'Z-Claude');
    assert.equal(fn(' AGY '), 'Antigravity');
  });
});
