/**
 * v248 - the native-app login sheet leads with "Sign in with Google" and keeps
 * the pairing code behind "Use a pairing code instead". Renders the REAL
 * showLogin (sliced from public/app.js; APP_JS overrides the path for the
 * red-first proof) with a stub bridge. The no-bridge sheet's rendered text is
 * pinned byte-for-byte here as well (twin of gateway-shell's HEAD pin).
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP_SRC = readFileSync(process.env.APP_JS || join(PKG_ROOT, 'public', 'app.js'), 'utf8'); // APP_JS: mutation-proof override

interface FakeEl { tag: string; attrs: Record<string, unknown>; kids: unknown[]; replaceChildren: (...k: unknown[]) => void; focus: () => void }
const clean = (k: unknown[]) => k.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  const el: FakeEl = {
    tag, attrs: { ...(attrs ?? {}) }, kids: clean(children),
    replaceChildren(...k: unknown[]) { el.kids = clean(k); },
    focus() {},
  };
  return el;
}
const isEl = (x: unknown): x is FakeEl => !!x && typeof x === 'object' && typeof (x as FakeEl).tag === 'string';
function walk(el: FakeEl): FakeEl[] {
  const out: FakeEl[] = [el];
  for (const c of el.kids) if (isEl(c)) out.push(...walk(c));
  return out;
}
function textOf(n: unknown): string {
  if (typeof n === 'string') return n;
  return isEl(n) ? n.kids.map(textOf).join('|') : '';
}
const buttons = (root: FakeEl) => walk(root).filter((e) => e.tag === 'button');
const button = (root: FakeEl, label: string) => buttons(root).find((b) => textOf(b) === label);
const codeInputs = (root: FakeEl) => walk(root).filter((e) => e.attrs['placeholder'] === '8-character code');

function sliceFn(name: string): string {
  const plain = APP_SRC.indexOf(`\nfunction ${name}(`);
  assert.ok(plain !== -1, `function ${name} not found`);
  const end = APP_SRC.indexOf('\n}', plain + 1);
  return APP_SRC.slice(plain + 1, end + 2);
}

/** The whole U-AND-ADAPTER block (vi-native-adapter:BEGIN..END), verbatim.
 *  showLogin drives the bridge only through the adapter helpers, so its
 *  sandbox carries the REAL adapter block — not a re-implementation. */
function adapterBlock(): string {
  const begin = APP_SRC.indexOf('/* vi-native-adapter:BEGIN */');
  const end = APP_SRC.indexOf('/* vi-native-adapter:END */');
  assert.ok(begin !== -1 && end !== -1 && end > begin, 'vi-native-adapter block not found');
  return APP_SRC.slice(begin, end + '/* vi-native-adapter:END */'.length);
}

type FetchImpl = (url: string, init: { body: string }) => Promise<unknown>;
function load(windowObj: Record<string, unknown>, fetchImpl?: FetchImpl) {
  const src = [adapterBlock(), sliceFn('showLogin')].join('\n');
  const factory = new Function(
    'h', 'state', 'window', 'API', 'stopPolling', 'stopLiveWatch', 'stopAllAudio',
    'disconnectStream', 'viewRoot', 'micMark', 'googleSignInStart', 'saveSession', 'fetch', 'history', 'location', 'showList',
    `${src}\n; return showLogin;`,
  );
  const root = makeEl('div', {});
  const posts: { url: string; body: unknown }[] = [];
  const saved: unknown[][] = [];
  const showLogin = factory(
    makeEl, { view: null, authOptions: { gatewayUrl: null, instanceId: null, via: null } }, windowObj, '/api/v1',
    () => {}, () => {}, () => {}, () => {}, () => root, () => makeEl('span', { class: 'mic-mark' }),
    async () => {}, (t: string, tid: string) => { saved.push([t, tid]); },
    async (url: string, init: { body: string }) => {
      posts.push({ url, body: JSON.parse(init.body) });
      if (fetchImpl) return fetchImpl(url, init);
      return { ok: true, json: async () => ({ ok: true, session_token: 'T', tenant_id: 't-1' }) };
    },
    { replaceState() {} }, {}, () => {},
  ) as (m?: string, o?: { codeOpen?: boolean }) => void;
  return { showLogin, root, posts, saved };
}

describe('login sheet inside the Android app (v248)', () => {
  it('leads with Sign in with Google; the code field hides behind "Use a pairing code instead" and still pairs', async () => {
    let signIns = 0;
    const { showLogin, root, posts, saved } = load({ VoiceInboxNative: { signIn: () => { signIns += 1; } } });
    showLogin();
    assert.equal(textOf(buttons(root)[0]), 'Sign in with Google', 'the first action is Google sign-in');
    assert.equal(button(root, 'Sign in'), undefined, 'no bare "Sign in" label');
    await (buttons(root)[0].attrs['onclick'] as () => void)();
    assert.equal(signIns, 1);
    assert.equal(codeInputs(root).length, 0, 'code field not visible before the toggle');
    assert.equal(button(root, 'Sign in with code'), undefined);
    // no hint before the toggle implies a code is required
    assert.ok(!/code|pair/i.test(textOf(root).replace('Use a pairing code instead', '')), 'no code wording on the sheet before the toggle');
    const toggle = button(root, 'Use a pairing code instead');
    assert.ok(toggle, 'secondary toggle present');
    await (toggle!.attrs['onclick'] as () => void)();
    const [input] = codeInputs(root);
    assert.ok(input, 'code field revealed');
    assert.ok(button(root, 'Sign in with code'), 'code submit revealed');
    (input as unknown as { value: string }).value = ' ABCD1234 ';
    const form = walk(root).find((e) => e.tag === 'form')!;
    await (form.attrs['onsubmit'] as (ev: unknown) => Promise<void>)({ preventDefault() {} });
    assert.deepEqual(posts, [{ url: '/api/v1/pair/exchange', body: { code: 'ABCD1234' } }]);
    assert.deepEqual(saved, [['T', 't-1']]);
  });

  it('a wrong code or a network failure re-renders with the code field showing + the error notice; a later correct code still works', async () => {
    let attempt = 0;
    const { showLogin, root, posts, saved } = load({ VoiceInboxNative: { signIn: () => {} } }, async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, json: async () => ({ ok: false, error: 'bad' }) };
      if (attempt === 2) throw new Error('offline');
      return { ok: true, json: async () => ({ ok: true, session_token: 'T2', tenant_id: 't-2' }) };
    });
    const submit = async () => {
      const [input] = codeInputs(root);
      assert.ok(input, 'code field present before submit');
      (input as unknown as { value: string }).value = 'WRONG123';
      const form = walk(root).find((e) => e.tag === 'form')!;
      await (form.attrs['onsubmit'] as (ev: unknown) => Promise<void>)({ preventDefault() {} });
    };
    showLogin();
    await (button(root, 'Use a pairing code instead')!.attrs['onclick'] as () => void)();
    await submit(); // 1: rejected code
    assert.equal(codeInputs(root).length, 1, 'code field visible after a rejected code');
    assert.ok(button(root, 'Sign in with code'), 'code submit visible');
    assert.ok(textOf(root).includes('That code did not work'), 'error notice shown');
    assert.equal(textOf(buttons(root)[0]), 'Sign in with Google', 'Google still leads');
    await submit(); // 2: network throw
    assert.equal(codeInputs(root).length, 1, 'code field visible after a network failure');
    assert.ok(textOf(root).includes('Could not reach the server'), 'network notice shown');
    await submit(); // 3: correct
    assert.equal(posts.length, 3);
    assert.deepEqual(saved, [['T2', 't-2']]);
    // any other re-entry (no options) still starts collapsed
    showLogin('Your session expired. Sign in again.');
    assert.equal(codeInputs(root).length, 0);
  });

  it('no bridge: the sheet text is byte-identical to the pre-change sheet', () => {
    const { showLogin, root } = load({});
    showLogin();
    assert.equal(
      textOf(root),
      '|Voice Inbox|Your assistant — speak or type what you need, and get answers back here.' +
      '||Sign in|Sign in with Google|Type /pair in your assistant chat to get a code. It works once and expires in 10 minutes.',
    );
    assert.equal(codeInputs(root).length, 1);
  });
});
