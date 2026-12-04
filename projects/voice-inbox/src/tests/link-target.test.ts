/**
 * WP-2 (2026-11-13) - same-origin anchors navigate in the APK WebView.
 *
 * REAL linkTargetFor sliced from public/app.js and executed in a `new
 * Function` sandbox with a location stub (the steer-queue-ui.test.ts
 * real-source idiom), plus source pins that keep every anchor site on the
 * helper — a seventh hardcoded `target: '_blank'` anchor must fail here.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

const APP_ORIGIN = 'https://voice-inbox-relay.exampleterm11.workers.dev';

/** Slice `function linkTargetFor(` out of the real app.js: from its start to
 *  the next top-level construct (comment/function/const). */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `function ${name}() not found in public/app.js`);
  const rest = s.slice(idx);
  const m = /\n(?:\/\*\*|\s*(?:async )?function |const |let )/.exec(rest.slice(1));
  return m ? rest.slice(0, 1 + m.index) : rest;
}

function makeLinkTargetFor(locHref: string, locOrigin: string): (href: unknown) => string | undefined {
  const decl = sliceFn(APP_SRC, 'linkTargetFor');
  const factory = new Function('location', `${decl}\n; return { linkTargetFor };`);
  return factory({ href: locHref, origin: locOrigin }).linkTargetFor;
}

describe('WP-2 - same-origin links navigate in the app (linkTargetFor)', () => {
  it('L1: an absolute same-origin URL returns undefined (no target attribute)', () => {
    const f = makeLinkTargetFor(APP_ORIGIN + '/index.html', APP_ORIGIN);
    assert.equal(
      f(APP_ORIGIN + '/todos-import.html#x'),
      undefined,
      'the to-do transfer link must navigate in the WebView, never _blank'
    );
    assert.equal(f(APP_ORIGIN + '/'), undefined);
  });

  it('L2: a different origin keeps _blank', () => {
    const f = makeLinkTargetFor(APP_ORIGIN + '/index.html', APP_ORIGIN);
    assert.equal(f('https://example.com/x'), '_blank');
    assert.equal(f('https://telegram.me/somechat'), '_blank');
    assert.equal(f('http://other.example.net/a?b=1'), '_blank', 'same scheme, different origin still _blank');
  });

  it('L3: a relative path resolves against the app origin -> undefined', () => {
    const f = makeLinkTargetFor(APP_ORIGIN + '/index.html', APP_ORIGIN);
    assert.equal(f('/todos-import.html'), undefined);
    assert.equal(f('settings.html'), undefined);
  });

  it('L4: a scheme-bearing non-http href keeps _blank', () => {
    const f = makeLinkTargetFor(APP_ORIGIN + '/index.html', APP_ORIGIN);
    assert.equal(f('javascript:alert(1)'), '_blank', 'non-http schemes are never same-origin');
    assert.equal(f('mailto:a@b.c'), '_blank');
    assert.equal(f('data:text/plain,x'), '_blank');
  });

  it('L5: a same-origin URL spelled with a DIFFERENT origin in location.href stays _blank', () => {
    // Guard against a flipped comparison: the stub origin must be what the
    // helper compares against, not a hardcoded string in the helper.
    const f = makeLinkTargetFor('https://other-host.example/index.html', 'https://other-host.example');
    assert.equal(f(APP_ORIGIN + '/todos-import.html'), '_blank');
    assert.equal(f('https://other-host.example/x'), undefined);
  });

  // ------------------------------------------------- source pins (real app.js)
  it('P1: exactly one linkTargetFor definition', () => {
    assert.equal((APP_SRC.match(/function linkTargetFor\(/g) ?? []).length, 1,
      'one helper, no shadow copies');
  });

  it('P2: every anchor target routes through the helper', () => {
    const calls = APP_SRC.match(/linkTargetFor\(/g) ?? [];
    assert.ok(calls.length > 1, 'the helper is applied at anchor sites, not only defined');
    const targetSites = APP_SRC.match(/(?<![\w-])target:\s*[^,}\n]+/g) ?? [];
    const offHelper = targetSites.filter((t) => !/^target:\s*linkTargetFor\(/.test(t));
    assert.deepEqual(offHelper, [],
      'every target: attribute must come from linkTargetFor() — no hardcoded anchor site');
    assert.equal((APP_SRC.match(/target:\s*linkTargetFor\(/g) ?? []).length, calls.length - 1,
      'every non-definition occurrence is an anchor site through the helper');
  });

  it('P3: no hardcoded target anchor site remains outside the helper', () => {
    // The helper itself never spells `target:` — so ANY `target: '_blank'`
    // literal left in app.js is a hardcoded anchor site that bypasses the
    // helper. Adding a seventh site without the helper fails this pin.
    assert.equal((APP_SRC.match(/target:\s*'_blank'/g) ?? []).length, 0,
      "every anchor's target must come from linkTargetFor");
  });

  it('P4: the shell rides the same version on both files (parity pin)', () => {
    const appV = /^const SHELL_VERSION = 'v(\d+)';$/m.exec(APP_SRC)?.[1];
    const swSrc = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');
    const swV = /^const SHELL_CACHE = 'voice-inbox-shell-v(\d+)';$/m.exec(swSrc)?.[1];
    assert.ok(appV && swV, 'SHELL_VERSION / SHELL_CACHE lines resolve');
    assert.equal(appV, swV, 'app.js and sw.js versions must match');
    assert.equal((swSrc.match(new RegExp(`^// v${appV}:`, 'gm')) ?? []).length, 1,
      'exactly one changelog line for the current shell version');
  });
});
