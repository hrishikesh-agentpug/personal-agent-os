/**
 * Cloud-gateway WP-08 — the browser shell of the pass door (SPEC contracts
 * 8, 13.6, 13.7, 15).
 *
 * At boot the page may arrive as `origin/#pass=<P>` (a one-tap sign-in link
 * from the gateway, contract 8): the fragment must be redeemed BEFORE
 * anything else clears the hash (consumeNotificationLink clears every hash),
 * with a raw fetch so a refusal never routes through api()'s 401 handler,
 * and a refusal never clears an existing token. The login sheet grows a
 * gateway primary button; the Android WebView gets a native sign-in hand-off
 * (the WebView never loads Google, contract 7); Settings → About grows the
 * Profiles block (contract 13.7). Web push subscribes only when /auth/options
 * affirmatively answered `via: 'direct'` (unknown ⇒ no subscription).
 *
 * Pins owned here (contract 15): `#pass=` — owner relay/gateway-protocol.js,
 * consumer public/app.js (the literal regex, asserted byte-for-byte); the
 * four native bridge names (`nativeSession signIn openProfileSwitcher
 * profileCount`) — WP-15's NativeBridgeContractPinTest reads this file's
 * assertions to pin NativeBridge.java, so the names live in ONE place here.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { PASS_FRAGMENT_KEY, passFragment } from '../../relay/gateway-protocol.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(process.env.APP_JS || join(PKG_ROOT, 'public', 'app.js'), 'utf8'); // APP_JS: mutation-proof override
const API_BASE = '/api/v1';

// --- Fake DOM helpers (relay-privilege-shell.test.ts idiom) -------------------

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  kids: unknown[];
  replaceChildren: (...kids: unknown[]) => void;
}

function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  const el: FakeEl = {
    tag,
    attrs: { ...(attrs ?? {}) }, // raw: onclick stays a function
    kids: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    replaceChildren(...kids: unknown[]) {
      el.kids = kids.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
    },
  };
  (el as unknown as { focus: () => void }).focus = () => {};
  return el;
}

function isEl(x: unknown): x is FakeEl {
  return !!x && typeof x === 'object' && typeof (x as FakeEl).tag === 'string';
}
function walk(el: FakeEl): FakeEl[] {
  const out: FakeEl[] = [el];
  for (const c of el.kids) if (isEl(c)) out.push(...walk(c));
  return out;
}
function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (isEl(node)) return node.kids.map(textOf).join('|');
  return '';
}
function byClass(root: FakeEl, cls: string): FakeEl[] {
  return walk(root).filter((e) => String(e.attrs['class'] ?? '').split(' ').includes(cls));
}
function byTag(root: FakeEl, tag: string): FakeEl[] {
  return walk(root).filter((e) => e.tag === tag);
}
function buttonIn(root: FakeEl, label: string): FakeEl | undefined {
  return walk(root).find((e) => e.tag === 'button' && textOf(e) === label);
}
async function click(el: FakeEl): Promise<void> {
  const fn = el.attrs['onclick'];
  assert.equal(typeof fn, 'function');
  await (fn as () => unknown)();
}

// --- Source slicing (the repo's sliceFunction idiom; walks back `async `) ----

/** A top-level `function <name>(` / `async function <name>(` through the first column-0 `}`. */
function sliceFn(name: string): string {
  const plain = APP_SRC.indexOf(`\nfunction ${name}(`);
  const asy = APP_SRC.indexOf(`\nasync function ${name}(`);
  assert.ok(plain !== -1 || asy !== -1, `function ${name} not found in public/app.js`);
  const at = asy !== -1 ? asy : plain;
  const end = APP_SRC.indexOf('\n}', at + 1);
  assert.ok(end !== -1, `function ${name} has no closing brace`);
  return APP_SRC.slice(at + 1, end + 2);
}

/** A one-line `const <prefix>...;` declaration, verbatim. */
function sliceConstLine(prefix: string): string {
  const at = APP_SRC.indexOf(prefix);
  assert.ok(at !== -1, `const not found in public/app.js: ${prefix}`);
  const end = APP_SRC.indexOf(';', at);
  assert.ok(end !== -1, `const has no semicolon: ${prefix}`);
  return APP_SRC.slice(at, end + 1);
}

/** The whole U-AND-ADAPTER block (vi-native-adapter:BEGIN..END), verbatim.
 *  Every sliced UI function (adoptNativeSession, showLogin, the About pane)
 *  drives the bridge only through the adapter helpers, so each sandbox that
 *  executes one carries the REAL adapter block — not a re-implementation of
 *  its semantics. */
function adapterBlock(): string {
  const begin = APP_SRC.indexOf('/* vi-native-adapter:BEGIN */');
  const end = APP_SRC.indexOf('/* vi-native-adapter:END */');
  assert.ok(begin !== -1 && end !== -1 && end > begin, 'vi-native-adapter block not found in public/app.js');
  return APP_SRC.slice(begin, end + '/* vi-native-adapter:END */'.length);
}

/** Today's (pre-WP-08) login sheet rendered text, captured with the same
 * stubs this file renders with — the byte-for-byte pin for the no-gateway,
 * no-bridge branch. */
const HEAD_LOGIN_TEXT =
  '|Voice Inbox|Your assistant — speak or type what you need, and get answers back here.' +
  '||Sign in|Sign in with Google|Type /pair in your assistant chat to get a code. It works once and expires in 10 minutes.';

// --- Sandboxes ---------------------------------------------------------------

/** Load the real redeemPassFragment with location/fetch/saveSession stubbed.
 * `log` records replaceState and fetch calls IN ORDER (the clear-before-post
 * pin); `saved` records saveSession args. */
function makeRedeem(opts: { hash: string; fetchImpl: (url: string, init?: Record<string, unknown>) => Promise<unknown>; saved: unknown[][]; log: string[] }) {
  const src = [sliceConstLine('const PASS_FRAGMENT_RE'), sliceFn('redeemPassFragment')].join('\n');
  const factory = new Function('API', 'location', 'fetch', 'saveSession', 'history', `${src}\n; return redeemPassFragment;`);
  return factory(
    API_BASE,
    {
      hash: opts.hash,
      pathname: '/app',
      search: '?x=1',
    },
    (url: string, init?: Record<string, unknown>) => { opts.log.push('fetch'); return opts.fetchImpl(url, init); },
    (token: string, tenantId: string) => { opts.saved.push([token, tenantId]); },
    { replaceState() { opts.log.push('replaceState'); } },
  ) as () => Promise<'ok' | 'failed' | 'none'>;
}

/** Load the real fetchAuthOptions with fetch left global (MockTimers owns
 * setTimeout) and a caller-owned `state`. */
function makeFetchAuthOptions(state: { authOptions: { gatewayUrl: string | null; instanceId: string | null; via: string | null; directSso?: boolean | null } }, fetchImpl: (url: string) => Promise<unknown>) {
  const src = [sliceConstLine('const AUTH_OPTIONS_TIMEOUT_MS'), sliceFn('fetchAuthOptions')].join('\n');
  const factory = new Function('API', 'state', 'fetch', `${src}\n; return fetchAuthOptions;`);
  return factory(API_BASE, state, fetchImpl) as () => Promise<void>;
}

/** Load the real adoptNativeSession with the bridge, getToken and saveSession stubbed. */
function makeAdopt(opts: { native: unknown; token: string; saved: unknown[][] }) {
  const factory = new Function('window', 'getToken', 'saveSession', `${adapterBlock()}\n${sliceFn('adoptNativeSession')}\n; return adoptNativeSession;`);
  return factory(
    { VoiceInboxNative: opts.native },
    () => opts.token,
    (token: string, tenantId: string) => { opts.saved.push([token, tenantId]); },
  ) as () => void;
}

/** Load the real showLogin + nativeBridgeHas with everything else stubbed.
 * `nav._href` records location.href assignments; `nav.google` counts
 * googleSignInStart calls. */
function makeShowLogin(state: Record<string, unknown>, windowObj: Record<string, unknown>) {
  const src = [adapterBlock(), sliceFn('showLogin')].join('\n');
  const factory = new Function(
    'h', 'state', 'window', 'API', 'stopPolling', 'stopLiveWatch', 'stopAllAudio',
    'disconnectStream', 'viewRoot', 'micMark', 'googleSignInStart', 'saveSession', 'fetch', 'history', 'location',
    `${src}\n; return showLogin;`,
  );
  const viewRootEl = makeEl('div', {});
  const nav: Record<string, unknown> = { _href: '', google: 0 };
  const location: Record<string, unknown> = {};
  Object.defineProperty(location, 'href', {
    set(v: unknown) { nav._href = String(v); },
    get() { return nav._href; },
  });
  const showLogin = factory(
    makeEl, state, windowObj, API_BASE,
    () => {}, () => {}, () => {}, () => {}, () => viewRootEl,
    () => makeEl('span', { class: 'mic-mark' }),
    async () => { nav.google = (nav.google as number) + 1; },
    () => {}, async () => ({}), { replaceState() {} },
    location,
  ) as (message?: string) => void;
  return { showLogin, viewRootEl, nav };
}

/** Load the real settingsAboutPane (it may reference only state/h/window inside
 * the settings-ui slice window). */
function makeAbout(state: Record<string, unknown>, windowObj: Record<string, unknown>) {
  const factory = new Function('h', 'state', 'window', 'location', 'SHELL_VERSION', 'renderSettingsBody',
    `${adapterBlock()}\n${sliceFn('settingsAboutPane')}\n; return settingsAboutPane;`);
  // renderSettingsBody: the adapter's async re-render callback — the pane's
  // profileCount read passes it as nativeSyncValue's onAnswer, so an absent
  // identifier would throw inside the pane's try and read as count 0.
  return factory(makeEl, state, windowObj, { origin: 'http://127.0.0.1:8995' }, 'v242', () => {}) as () => FakeEl;
}

const defaultAuthOptions = () => ({ gatewayUrl: null, instanceId: null, via: null });

// ---

describe('gateway shell — the pass door in the browser (WP-08)', () => {
  it('twin pin: the codec owns #pass=; app.js carries the byte-twin regex literal', () => {
    assert.equal(PASS_FRAGMENT_KEY, 'pass');
    assert.equal(passFragment('X'), '#pass=X');
    assert.ok(
      APP_SRC.includes('const PASS_FRAGMENT_RE = /^#pass=([A-Za-z0-9_.-]+)$/;'),
      'app.js must carry the literal twin of relay/gateway-protocol.js passFragment()',
    );
  });

  it('bridge-name pin: all four contract-13.7 bridge names appear in app.js', () => {
    // U-AND-ADAPTER: app.js touches the bridge ONLY through the adapter
    // (native-adapter.test.ts NA1), so the contract-13.7 names appear as the
    // adapter's string arguments, not dot accesses. Each name must still be
    // present as an adapter bridge-method name — NativeBridgeContractPinTest
    // pins the same four names on NativeBridge.java (contract 15: one place).
    const viaAdapter = (name: string): boolean =>
      APP_SRC.includes(`nativeBridgeHas('${name}')`) || APP_SRC.includes(`nativeBridgeCall('${name}'`);
    assert.ok(viaAdapter('signIn'), 'the native sign-in hand-off gate');
    assert.ok(viaAdapter('nativeSession'), 'native → page session bridge');
    assert.ok(viaAdapter('openProfileSwitcher'), 'native profile switcher');
    assert.ok(viaAdapter('profileCount'), 'native profile count');
  });

  it('boot order: auth options → pass redeem → native adoption → token gate → link consume', () => {
    const boot = sliceFn('boot');
    const at = (needle: string): number => {
      const i = boot.indexOf(needle);
      assert.ok(i !== -1, `boot must contain ${needle}`);
      return i;
    };
    assert.ok(at('fetchAuthOptions()') < at('redeemPassFragment()'));
    assert.ok(at('redeemPassFragment()') < at('adoptNativeSession()'));
    assert.ok(at('adoptNativeSession()') < at('if (!getToken())'));
    // consumeNotificationLink clears every hash — the pass fragment must be
    // redeemed (and its hash replaced) first.
    assert.ok(at('if (!getToken())') < at('consumeNotificationLink()'));
  });

  it('redeemPassFragment: clears the fragment first, posts {pass}, saves the session', async () => {
    const saved: unknown[][] = [];
    const log: string[] = [];
    let posted: unknown;
    const redeem = makeRedeem({
      hash: '#pass=abc.def',
      fetchImpl: async (_url, init) => {
        posted = init && init.body;
        return { ok: true, session_token: 'T', tenant_id: 't-1' };
      },
      saved,
      log,
    });
    assert.equal(await redeem(), 'ok');
    assert.deepEqual(saved, [['T', 't-1']]);
    assert.deepEqual(log, ['replaceState', 'fetch'], 'the fragment is cleared BEFORE the fetch');
    assert.equal(posted, '{"pass":"abc.def"}');
  });

  it('redeemPassFragment: a refusal (401) returns failed and never touches the session', async () => {
    const saved: unknown[][] = [];
    const log: string[] = [];
    const redeem = makeRedeem({
      hash: '#pass=stale',
      fetchImpl: async () => ({ ok: false, status: 401 }),
      saved,
      log,
    });
    assert.equal(await redeem(), 'failed');
    assert.deepEqual(saved, []);
    assert.deepEqual(log, ['replaceState', 'fetch'], 'the fragment is still cleared on a refusal');
  });

  it('redeemPassFragment: a thrown fetch returns failed, never throws', async () => {
    const saved: unknown[][] = [];
    const redeem = makeRedeem({
      hash: '#pass=x',
      fetchImpl: async () => { throw new Error('down'); },
      saved,
      log: [],
    });
    assert.equal(await redeem(), 'failed');
    assert.deepEqual(saved, []);
  });

  it('redeemPassFragment: no pass fragment means none, and no fetch at all', async () => {
    const saved: unknown[][] = [];
    const log: string[] = [];
    const redeem = makeRedeem({
      hash: '#c=vi-0123456789ab',
      fetchImpl: async () => { throw new Error('must not be called'); },
      saved,
      log,
    });
    assert.equal(await redeem(), 'none');
    assert.deepEqual(log, [], 'no replaceState, no fetch');
  });

  it('fetchAuthOptions: a never-answering options call gives up at 8 s with via unknown', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const state = { authOptions: defaultAuthOptions() };
      const fetchAuthOptions = makeFetchAuthOptions(state, () => new Promise(() => {}));
      let done = false;
      const p = fetchAuthOptions().then(() => { done = true; });
      await new Promise((r) => setImmediate(r));
      assert.ok(!done, 'still waiting inside the 8 s window');
      mock.timers.tick(8000);
      await p;
      assert.ok(done, 'the call gave up at the timeout instead of hanging');
      assert.equal(state.authOptions.via, null, 'unknown stays unknown');
      assert.equal(state.authOptions.gatewayUrl, null);
    } finally {
      mock.timers.reset();
    }
  });

  it('fetchAuthOptions: a relay answer stores gateway_url/instance_id/via; a foreign via stays null', async () => {
    const state: { authOptions: { gatewayUrl: string | null; instanceId: string | null; via: string | null } } =
      { authOptions: defaultAuthOptions() };
    let calls = 0;
    const fetchAuthOptions = makeFetchAuthOptions(state, async () => {
      calls += 1;
      if (calls === 1) return { ok: true, gateway_url: 'https://gw.example', instance_id: 'test-pc', via: 'relay' };
      return { ok: true, gateway_url: 'https://gw.example', instance_id: 'test-pc', via: 'carrier-pigeon' };
    });
    await fetchAuthOptions();
    assert.deepEqual(state.authOptions, { gatewayUrl: 'https://gw.example', instanceId: 'test-pc', via: 'relay', directSso: null });
    await fetchAuthOptions();
    assert.equal(state.authOptions.via, null, 'a foreign via value is not trusted');
  });

  it('fetchAuthOptions: direct_sso true, false and absent give directSso true, false and null', async () => {
    const cases: Array<{ body: Record<string, unknown>; want: boolean | null }> = [
      { body: { direct_sso: true }, want: true },
      { body: { direct_sso: false }, want: false },
      { body: {}, want: null },
      { body: { direct_sso: 'nope' }, want: null },
    ];
    for (const c of cases) {
      const state: { authOptions: { gatewayUrl: string | null; instanceId: string | null; via: string | null; directSso: boolean | null } } =
        { authOptions: { gatewayUrl: null, instanceId: null, via: null, directSso: null } };
      const fetchAuthOptions = makeFetchAuthOptions(state, async () => ({ ok: true, gateway_url: null, instance_id: null, via: 'direct', ...c.body }));
      await fetchAuthOptions();
      assert.equal(state.authOptions.directSso, c.want, `direct_sso ${JSON.stringify(c.body)} -> directSso ${String(c.want)}`);
    }
  });

  it('push guard: boot subscribes web push only on an affirmatively direct origin', () => {
    const boot = sliceFn('boot');
    assert.ok(boot.includes("state.authOptions.via === 'direct'"), 'the push guard must read the affirmative via');
    assert.ok(!APP_SRC.includes("!== 'relay'"), 'no negated via check anywhere — unknown must not subscribe');
  });

  it('push guard: the notification banner subscribes only on an affirmative direct via (RECHECK-1)', () => {
    // Contract 8's residual, closed here: the banner's granted handler used
    // to subscribe on ANY origin. A relay/unknown origin grants the
    // permission only; the subscription happens through boot's own gate.
    const banner = sliceFn('maybeRenderNotifBanner');
    assert.ok(banner.includes("state.authOptions.via === 'direct'"), 'the banner subscribe must read the affirmative via');
  });

  it('adoptNativeSession: adopts a different native token; empty or a throwing bridge leaves the session alone', () => {
    const saved: unknown[][] = [];
    const adopt = makeAdopt({
      native: { nativeSession: () => '{"token":"N","tenant_id":"t-2"}' },
      token: 'OLD',
      saved,
    });
    adopt();
    assert.deepEqual(saved, [['N', 't-2']]);

    const saved2: unknown[][] = [];
    makeAdopt({ native: { nativeSession: () => '' }, token: 'OLD', saved: saved2 })();
    assert.deepEqual(saved2, [], 'an empty bridge value adopts nothing');

    const saved3: unknown[][] = [];
    const throwing = makeAdopt({
      native: { nativeSession: () => { throw new Error('bridge blew up'); } },
      token: 'OLD',
      saved: saved3,
    });
    assert.doesNotThrow(() => throwing());
    assert.deepEqual(saved3, []);

    const saved4: unknown[][] = [];
    makeAdopt({ native: { nativeSession: () => '{"token":"OLD","tenant_id":"t-2"}' }, token: 'OLD', saved: saved4 })();
    assert.deepEqual(saved4, [], 'a token identical to the stored one is not re-saved');
  });

  it('showLogin: a native bridge gets a Sign in with Google hand-off, no web Google button, pairing code behind a toggle', async () => {
    let signedIn = 0;
    const state = { view: null, authOptions: defaultAuthOptions() };
    const { showLogin, viewRootEl } = makeShowLogin(state, {
      VoiceInboxNative: { signIn: () => { signedIn += 1; } },
    });
    showLogin();
    const btn = buttonIn(viewRootEl, 'Sign in with Google');
    assert.ok(btn, 'the primary Sign in with Google button renders');
    await click(btn!);
    assert.equal(signedIn, 1, 'the tap hands off to the native bridge');
    assert.equal(byClass(viewRootEl, 'act-google').length, 0, 'no web Google button — the WebView never loads Google');
    assert.equal(byTag(viewRootEl, 'input').length, 0, 'the code field is hidden until the toggle');
    await click(buttonIn(viewRootEl, 'Use a pairing code instead')!);
    assert.ok(walk(viewRootEl).some((e) => e.attrs['placeholder'] === '8-character code'), 'the pairing code field appears after the toggle');
  });

  it('showLogin: gateway options get a primary Sign in to <gateway>/start?return=web&dest=<id> and the on-this-server Google label', async () => {
    const state = {
      view: null,
      authOptions: { gatewayUrl: 'https://gw.example', instanceId: 'test-pc', via: 'relay' },
    };
    const { showLogin, viewRootEl, nav } = makeShowLogin(state, {});
    showLogin();
    const btn = buttonIn(viewRootEl, 'Sign in');
    assert.ok(btn, 'the primary Sign in button renders');
    await click(btn!);
    assert.equal(nav._href, 'https://gw.example/start?return=web&dest=test-pc');
    const google = byClass(viewRootEl, 'act-google')[0];
    assert.ok(google, 'the Google button stays as the fallback door');
    assert.equal(textOf(google), 'Sign in with Google on this server');
    const pairing = buttonIn(viewRootEl, 'Sign in')!;
    void pairing;
    assert.ok(byTag(viewRootEl, 'input').length >= 1, 'the pairing form stays');
  });

  it('showLogin: neither bridge nor gateway options render today\'s sheet byte-for-byte', () => {
    const state = { view: null, authOptions: defaultAuthOptions() };
    const { showLogin, viewRootEl } = makeShowLogin(state, {});
    showLogin();
    assert.equal(textOf(viewRootEl), HEAD_LOGIN_TEXT);
  });

  it('showLogin: an instance that signs in only through the door shows no on-this-server Google button, hides the pairing code behind Use a pairing code instead, and still leads to the door', async () => {
    const state = {
      view: null,
      authOptions: { gatewayUrl: 'https://gw.example', instanceId: 'test-pc', via: 'direct', directSso: false },
    };
    const { showLogin, viewRootEl, nav } = makeShowLogin(state, {});
    showLogin();
    assert.equal(byClass(viewRootEl, 'act-google').length, 0, 'no on-this-server Google button');
    assert.equal(byTag(viewRootEl, 'input').length, 0, 'no input rendered');
    assert.ok(!textOf(viewRootEl).includes('/pair'), 'no /pair hint');
    const signIn = buttonIn(viewRootEl, 'Sign in');
    assert.ok(signIn, 'the primary Sign in to the door renders');
    await click(signIn!);
    assert.equal(nav._href, 'https://gw.example/start?return=web&dest=test-pc');
    await click(buttonIn(viewRootEl, 'Use a pairing code instead')!);
    assert.ok(walk(viewRootEl).some((e) => e.attrs['placeholder'] === '8-character code'), 'the pairing code field appears after the toggle');
    await click(buttonIn(viewRootEl, 'Use a pairing code instead')!);
    assert.equal(byTag(viewRootEl, 'input').length, 0, 'no input after toggling again');
  });

  it('showLogin: an instance with the door and its own Google sign-in keeps the on-this-server Google label and the open pairing form', () => {
    const state = {
      view: null,
      authOptions: { gatewayUrl: 'https://gw.example', instanceId: 'test-pc', via: 'direct', directSso: true },
    };
    const { showLogin, viewRootEl } = makeShowLogin(state, {});
    showLogin();
    const google = byClass(viewRootEl, 'act-google');
    assert.equal(google.length, 1, 'one act-google element');
    assert.equal(textOf(google[0]), 'Sign in with Google on this server');
    assert.ok(byTag(viewRootEl, 'input').length >= 1, 'the pairing form is open');
  });

  it('About: a native bridge with >1 profiles gets a Switch profile button', async () => {
    let opened = 0;
    const state = { authOptions: defaultAuthOptions(), meRole: null };
    const pane = makeAbout(state, {
      VoiceInboxNative: {
        openProfileSwitcher: () => { opened += 1; },
        profileCount: () => 2,
      },
    });
    const rendered = pane();
    assert.ok(walk(rendered).some((e) => e.tag === 'h3' && textOf(e) === 'Profiles'), 'the Profiles block renders');
    const btn = buttonIn(rendered, 'Switch profile');
    assert.ok(btn, 'the native switch button renders');
    await click(btn!);
    assert.equal(opened, 1);
  });

  it('About: a native bridge with one profile renders no Profiles block', () => {
    const state = { authOptions: defaultAuthOptions(), meRole: null };
    const pane = makeAbout(state, {
      VoiceInboxNative: { openProfileSwitcher: () => {}, profileCount: () => 1 },
    });
    const rendered = pane();
    assert.ok(!walk(rendered).some((e) => e.tag === 'h3' && textOf(e) === 'Profiles'));
  });

  it('About: bridge with one profile + gateway + operator renders NO web switch link (compound state)', () => {
    // The realistic co-occurrence the one-profile test above cannot express:
    // inside the Android WebView the bridge exists but holds a single
    // profile, while the origin ALSO reports a gateway and an operator role.
    // Contract 13.7: the web link is for browsers only — a native app uses
    // its own bridge switcher, never this fallback.
    const state = {
      authOptions: { gatewayUrl: 'https://gw.example', instanceId: 'test-pc', via: 'relay' },
      meRole: 'operator',
    };
    const pane = makeAbout(state, {
      VoiceInboxNative: { openProfileSwitcher: () => {}, profileCount: () => 1 },
    });
    const rendered = pane();
    assert.ok(!walk(rendered).some((e) => e.tag === 'h3' && textOf(e) === 'Profiles'), 'no Profiles block');
    assert.ok(!walk(rendered).some((e) => textOf(e) === 'Switch profile'), 'no web Switch profile link inside the WebView');
    assert.ok(!walk(rendered).some((e) => e.tag === 'a' && String(e.attrs['href'] ?? '').startsWith('https://gw.example')), 'no gateway href anywhere');
  });

  it('About: an operator on a gateway origin gets a Switch profile link to the gateway', () => {
    const state = {
      authOptions: { gatewayUrl: 'https://gw.example', instanceId: 'test-pc', via: 'relay' },
      meRole: 'operator',
    };
    const pane = makeAbout(state, {});
    const rendered = pane();
    assert.ok(walk(rendered).some((e) => e.tag === 'h3' && textOf(e) === 'Profiles'), 'the Profiles block renders');
    const link = walk(rendered).find((e) => e.tag === 'a' && textOf(e) === 'Switch profile');
    assert.ok(link, 'the gateway link renders');
    assert.equal(link!.attrs['href'], 'https://gw.example/');
  });

  it('About: no bridge, no gateway, or a non-operator role renders nothing', () => {
    const noGateway = makeAbout({ authOptions: defaultAuthOptions(), meRole: 'operator' }, {})();
    assert.ok(!walk(noGateway).some((e) => e.tag === 'h3' && textOf(e) === 'Profiles'));
    const nonOperator = makeAbout(
      { authOptions: { gatewayUrl: 'https://gw.example', instanceId: 'test-pc', via: 'relay' }, meRole: 'reader' },
      {},
    )();
    assert.ok(!walk(nonOperator).some((e) => e.tag === 'h3' && textOf(e) === 'Profiles'));
    const nullRole = makeAbout(
      { authOptions: { gatewayUrl: 'https://gw.example', instanceId: 'test-pc', via: 'relay' }, meRole: null },
      {},
    )();
    assert.ok(!walk(nullRole).some((e) => e.tag === 'h3' && textOf(e) === 'Profiles'));
  });
});
