/**
 * Telegram-elimination WP-02 (SPEC §2.1): the sign-in sheet's Google button.
 *
 * The operator-facing entry point moves from pairing-code-only to
 * sign-in-first: the sheet renders a "Sign in with Google" button ALWAYS
 * (the server decides availability — a hidden button teaches nothing), and
 * the break-glass code entry stays byte-identical beneath it.
 *
 * (a) Source pins on the showLogin slice: the button exists on the sheet,
 *     wired to googleSignInStart, and is type 'button' (a submit button
 *     would fire the code form); the code-entry path is untouched.
 * (b) Behavior of the REAL sliced googleSignInStart against a stubbed
 *     fetch/location/showLogin: the relative origin contract (the fetch is
 *     the app's own origin so the server derives the right redirect_uri for
 *     both localhost and the relay), navigation on success, and the exact
 *     plain-language notice copy on every failure shape.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

/** The exact plain-language failure copies the sheet may show. Change the
 *  copy HERE and in app.js in the same edit — these pins are the contract. */
const SSO_NOT_SETUP = 'Google sign-in is not set up on this server yet.';
const SSO_ORIGIN = 'This origin is not allowed for sign-in.';
const SSO_RATE = 'Too many attempts — try again in a minute.';
const SSO_UNREACHABLE = 'Could not reach the server — check your connection and try again.';

/** Slice one top-level `function <name>(` body (same idiom as
 *  conditional-client.test.ts; walks past an `async ` prefix). */
function sliceFn(name: string): string {
  const m = new RegExp(`\\n(?:async\\s+)?function ${name}\\(`).exec(SRC);
  assert.ok(m, `${name} not found in public/app.js`);
  const rest = SRC.slice(m.index + 1);
  const end = /\n(?:async\s+)?function \w+\(/.exec(rest.slice(1));
  return rest.slice(0, end ? 1 + end.index : rest.length);
}

const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ })
  .constructor as FunctionConstructor;

interface Stubbed {
  fetch: (url: string, init?: unknown) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  location: { href: string };
  notices: string[];
  run: () => Promise<void>;
}

/** Load the REAL sliced googleSignInStart with the three globals it touches
 *  injected as stubs. */
async function loadGoogleSignInStart(
  fetchImpl: Stubbed['fetch']
): Promise<Stubbed> {
  const src = sliceFn('googleSignInStart');
  const location = { href: 'https://sign-in-sheet.example/' };
  const notices: string[] = [];
  const factory = new AsyncFunction(
    'fetch',
    'location',
    'showLogin',
    `${src}\nreturn googleSignInStart;`
  );
  // The AsyncFunction constructor builds an async function — its CALL
  // returns a Promise of the body's return value, so await it here.
  const googleSignInStart = (await factory(
    fetchImpl,
    location,
    (message: string) => { notices.push(message); }
  )) as () => Promise<void>;
  return {
    fetch: fetchImpl,
    location,
    notices,
    run: () => googleSignInStart(),
  };
}

const okJson = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});
const errJson = (status: number) => ({
  ok: false,
  status,
  json: async () => ({ ok: false }),
});

// --- the button on the sheet (source pins) -----------------------------------

describe('sso sign-in sheet (WP-02)', () => {
  it('the sign-in sheet renders the Google button always, beside the code entry', () => {
    const login = sliceFn('showLogin');
    assert.ok(login.includes("'Sign in with Google'"), 'the Google button label must be on the sheet');
    assert.ok(login.includes('googleSignInStart'), 'the button must be wired to googleSignInStart');
    assert.ok(login.includes("type: 'button'"), 'the Google button must be type button — never submit the code form');
    // The button sits INSIDE the sign-in form's children (always rendered,
    // not behind any availability flag — the server decides availability).
    const formAt = login.indexOf("const form = h('form'");
    const btnAt = login.indexOf("'Sign in with Google'");
    const endAt = login.indexOf('codeInput.focus()');
    assert.ok(formAt !== -1 && btnAt > formAt && btnAt < endAt,
      "the button must be part of the form's children");
  });

  it('the break-glass code entry is byte-unchanged: /pair/exchange stays the one code path', () => {
    const login = sliceFn('showLogin');
    assert.ok(login.includes("'/pair/exchange'"), 'the code-entry exchange endpoint must stay');
    assert.ok(login.includes("'8-character code'"), 'the pairing-code field must stay');
    assert.ok(login.includes('Type /pair in your assistant chat to get a code.'),
      'the code-entry hint must stay');
  });
});

// --- googleSignInStart behavior (real sliced function, stubbed globals) ------

describe('googleSignInStart (WP-02)', () => {
  it('fetches the app’s OWN origin (relative URL) so the server derives the right redirect_uri', async () => {
    const calls: Array<{ url: string; init: unknown }> = [];
    const s = await loadGoogleSignInStart(async (url, init) => {
      calls.push({ url, init });
      return okJson({ ok: true, auth_url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' });
    });
    await s.run();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/v1/auth/sso/google/start');
    assert.equal(calls[0].init, undefined, 'a GET with no special init — the app’s own origin');
  });

  it('a 200 {ok, auth_url} navigates the whole page to the consent screen', async () => {
    const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x';
    const s = await loadGoogleSignInStart(async () => okJson({ ok: true, auth_url: authUrl }));
    await s.run();
    assert.equal(s.location.href, authUrl);
    assert.equal(s.notices.length, 0, 'success shows no notice');
  });

  it('a 404 (sso unconfigured) shows the exact plain notice and never navigates', async () => {
    const s = await loadGoogleSignInStart(async () => errJson(404));
    await s.run();
    assert.deepEqual(s.notices, [SSO_NOT_SETUP]);
    assert.equal(s.location.href, 'https://sign-in-sheet.example/');
  });

  it('a 403 (origin not allowed) shows the exact plain notice', async () => {
    const s = await loadGoogleSignInStart(async () => errJson(403));
    await s.run();
    assert.deepEqual(s.notices, [SSO_ORIGIN]);
    assert.equal(s.location.href, 'https://sign-in-sheet.example/');
  });

  it('a 429 (rate limited) shows the exact plain notice', async () => {
    const s = await loadGoogleSignInStart(async () => errJson(429));
    await s.run();
    assert.deepEqual(s.notices, [SSO_RATE]);
    assert.equal(s.location.href, 'https://sign-in-sheet.example/');
  });

  it('an unexpected failure shape (network down, 5xx, malformed body) still answers plainly', async () => {
    const net = await loadGoogleSignInStart(async () => { throw new TypeError('fetch failed'); });
    await net.run();
    assert.deepEqual(net.notices, [SSO_UNREACHABLE]);

    const server = await loadGoogleSignInStart(async () => errJson(503));
    await server.run();
    assert.deepEqual(server.notices, [SSO_NOT_SETUP]);

    const malformed = await loadGoogleSignInStart(async () => okJson({ unexpected: true }));
    await malformed.run();
    assert.deepEqual(malformed.notices, [SSO_NOT_SETUP]);
  });
});
