/**
 * One-tap profile chip (2026-11-23): the top-bar pill that names the profile
 * in use and switches with one tap, plus the About "Add a profile" button.
 * Sliced from the REAL public/app.js and run in a fake-DOM sandbox (the
 * gateway-shell.test.ts idiom). APP_JS overrides the source under test so the
 * suite can be pointed at a pre-change copy to prove it fails there.
 *
 * Pins: (1) visibility — no bridge, or a bridge without openProfileSwitcher,
 * or no gatewayUrl => no chip and the bar is unchanged; (2) label precedence —
 * bridge currentProfileLabel() > state.meInstanceLabel (the authenticated /me answer) > 'Profile'
 * (an empty or throwing bridge label falls through); (3) the "Work" colour
 * class and no other; (4) the three tap branches in their fixed order against
 * a spy bridge, each throwing-bridge-safe; (5) About "Add a profile" only for
 * a bridge holding exactly one profile that can signIn; (6) the label is NEVER read from the
 * pre-auth /auth/options answer (fetchAuthOptions drops it); boot stores it from /me;
 * (7) the chip rides every settings right slot, models cached or not; (8) sign-out clears
 * the account-scoped caches.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, '..', '..');
const APP_SRC = readFileSync(process.env.APP_JS || join(PKG_ROOT, 'public', 'app.js'), 'utf8');

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  kids: unknown[];
}

function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  return {
    tag,
    attrs: { ...(attrs ?? {}) },
    kids: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  };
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
function chipsIn(root: FakeEl): FakeEl[] {
  return walk(root).filter((e) => String(e.attrs['class'] ?? '').split(' ').includes('profile-chip'));
}
function click(el: FakeEl): void {
  const fn = el.attrs['onclick'];
  assert.equal(typeof fn, 'function');
  (fn as () => void)();
}

function sliceFn(name: string): string {
  const plain = APP_SRC.indexOf(`\nfunction ${name}(`);
  const asy = APP_SRC.indexOf(`\nasync function ${name}(`);
  assert.ok(plain !== -1 || asy !== -1, `function ${name} not found in app.js`);
  const at = asy !== -1 ? asy : plain;
  const end = APP_SRC.indexOf('\n}', at + 1);
  assert.ok(end !== -1, `function ${name} has no closing brace`);
  return APP_SRC.slice(at + 1, end + 2);
}

/** The whole U-AND-ADAPTER block (vi-native-adapter:BEGIN..END), verbatim.
 *  profileChip / topNavActions / settingsRightSlot / settingsAboutPane drive
 *  the bridge only through the adapter helpers, so their sandboxes carry the
 *  REAL adapter block — not a re-implementation of its semantics. */
function adapterBlock(): string {
  const begin = APP_SRC.indexOf('/* vi-native-adapter:BEGIN */');
  const end = APP_SRC.indexOf('/* vi-native-adapter:END */');
  assert.ok(begin !== -1 && end !== -1 && end > begin, 'vi-native-adapter block not found in app.js');
  return APP_SRC.slice(begin, end + '/* vi-native-adapter:END */'.length);
}

type Bridge = Record<string, unknown>;
const GATEWAY = { gatewayUrl: 'https://gw.example', instanceId: 'pc', via: 'direct' as const };

/** topNavActions + profileChip over a window stub; every other helper is a no-op stub. */
function makeTopNav(state: Record<string, unknown>, win: Record<string, unknown>) {
  const stubs = ['loadKb', 'navigate', 'refreshSystemStatus', 'openCommandsSheet', 'confirmSignOut',
    'gaugeIcon', 'bookIcon', 'commandIcon', 'exitIcon'];
  const body = `${adapterBlock()}\n${sliceFn('profileChip')}\n${sliceFn('topNavActions')}\n; return { topNavActions, profileChip };`;
  const factory = new Function('h', 'state', 'window', ...stubs, body);
  const noop = () => makeEl('i', null);
  return factory(makeEl, state, win, () => {}, () => {}, () => {}, () => {}, () => {}, noop, noop, noop, noop) as {
    topNavActions: (n?: number, extra?: unknown[]) => FakeEl;
    profileChip: () => FakeEl | null;
  };
}

function spyBridge(over: Bridge = {}): { bridge: Bridge; calls: string[] } {
  const calls: string[] = [];
  const bridge: Bridge = {
    openProfileSwitcher: () => { calls.push('openProfileSwitcher'); },
    switchToNextProfile: () => { calls.push('switchToNextProfile'); return true; },
    signIn: () => { calls.push('signIn'); },
    profileCount: () => 2,
    currentProfileLabel: () => 'Personal',
    ...over,
  };
  return { bridge, calls };
}

describe('profile chip — visibility', () => {
  it('no bridge => no chip at all (browser page unchanged)', () => {
    const { profileChip, topNavActions } = makeTopNav({ authOptions: { ...GATEWAY }, systemAttention: [] }, {});
    assert.equal(profileChip(), null);
    assert.equal(chipsIn(topNavActions()).length, 0);
  });

  it('a bridge without openProfileSwitcher => no chip', () => {
    const { bridge } = spyBridge();
    delete bridge.openProfileSwitcher;
    const { profileChip } = makeTopNav({ authOptions: { ...GATEWAY } }, { VoiceInboxNative: bridge });
    assert.equal(profileChip(), null);
  });

  it('bridge but no gatewayUrl => no chip', () => {
    const { bridge } = spyBridge();
    const { profileChip, topNavActions } = makeTopNav(
      { authOptions: { gatewayUrl: null, instanceId: null, via: null }, systemAttention: [] },
      { VoiceInboxNative: bridge },
    );
    assert.equal(profileChip(), null);
    assert.equal(chipsIn(topNavActions()).length, 0);
  });

  it('bridge + gatewayUrl => exactly one chip in the top bar, before the System control', () => {
    const { bridge } = spyBridge();
    const { topNavActions } = makeTopNav({ authOptions: { ...GATEWAY }, systemAttention: [] }, { VoiceInboxNative: bridge });
    const bar = topNavActions();
    assert.equal(chipsIn(bar).length, 1);
    const buttons = bar.kids.filter(isEl);
    assert.ok(String(buttons[0].attrs['class']).includes('profile-chip'), 'the chip leads the bar actions');
  });
});

describe('profile chip — label and colour', () => {
  it('currentProfileLabel() wins over the server label', () => {
    const { bridge } = spyBridge({ currentProfileLabel: () => 'Work' });
    const { profileChip } = makeTopNav({ authOptions: { ...GATEWAY }, meInstanceLabel: 'Personal' }, { VoiceInboxNative: bridge });
    assert.equal(textOf(profileChip()), 'Work');
  });

  it('an empty or whitespace bridge label falls back to the /me label', () => {
    for (const empty of ['', '   ', null]) {
      const { bridge } = spyBridge({ currentProfileLabel: () => empty });
      const { profileChip } = makeTopNav({ authOptions: { ...GATEWAY }, meInstanceLabel: 'Personal' }, { VoiceInboxNative: bridge });
      assert.equal(textOf(profileChip()), 'Personal');
    }
  });

  it('a throwing label bridge falls back too; a bridge with no label method uses the /me label', () => {
    const thrower = spyBridge({ currentProfileLabel: () => { throw new Error('bridge down'); } }).bridge;
    assert.equal(textOf(makeTopNav({ authOptions: { ...GATEWAY }, meInstanceLabel: 'Personal' }, { VoiceInboxNative: thrower }).profileChip()), 'Personal');
    const noLabel = spyBridge().bridge;
    delete noLabel.currentProfileLabel;
    assert.equal(textOf(makeTopNav({ authOptions: { ...GATEWAY }, meInstanceLabel: 'Work' }, { VoiceInboxNative: noLabel }).profileChip()), 'Work');
  });

  it("neither label => the word 'Profile'", () => {
    const bridge = spyBridge({ currentProfileLabel: () => '' }).bridge;
    assert.equal(textOf(makeTopNav({ authOptions: { ...GATEWAY } }, { VoiceInboxNative: bridge }).profileChip()), 'Profile');
  });

  it("only the label 'Work' gets the work colour class", () => {
    const work = makeTopNav({ authOptions: { ...GATEWAY } }, { VoiceInboxNative: spyBridge({ currentProfileLabel: () => 'Work' }).bridge }).profileChip()!;
    assert.ok(String(work.attrs['class']).split(' ').includes('profile-chip-work'));
    for (const other of ['Personal', 'work', 'Home', '']) {
      const chip = makeTopNav({ authOptions: { ...GATEWAY } }, { VoiceInboxNative: spyBridge({ currentProfileLabel: () => other }).bridge }).profileChip()!;
      assert.ok(!String(chip.attrs['class']).includes('profile-chip-work'), `label '${other}' keeps the normal accent`);
    }
  });
});

describe('profile chip — tap', () => {
  // The chip's tap handler awaits the adapter (identical end state on the
  // 2.0.4 sync path; 2.0.5 rides the ticket), so a tap test awaits this
  // flush before it asserts what the handler did.
  const flush = async (): Promise<void> => { await new Promise<void>((resolve) => setImmediate(resolve)); };
  async function tap(over: Bridge): Promise<string[]> {
    const { bridge, calls } = spyBridge(over);
    click(makeTopNav({ authOptions: { ...GATEWAY } }, { VoiceInboxNative: bridge }).profileChip()!);
    await flush();
    return calls;
  }

  it('exactly two profiles with switchToNextProfile => switches straight over', async () => {
    assert.deepEqual(await tap({ profileCount: () => 2 }), ['switchToNextProfile']);
  });

  it('a declined native switch (false / not true) falls back to the picker exactly once', async () => {
    for (const declined of [false, undefined, 0, 'no']) {
      const log: string[] = [];
      const { bridge } = spyBridge({
        profileCount: () => 2,
        switchToNextProfile: () => { log.push('switchToNextProfile'); return declined as never; },
        openProfileSwitcher: () => { log.push('openProfileSwitcher'); },
      });
      click(makeTopNav({ authOptions: { ...GATEWAY } }, { VoiceInboxNative: bridge }).profileChip()!);
      await flush();
      assert.deepEqual(log, ['switchToNextProfile', 'openProfileSwitcher'], 'declined value ' + String(declined));
    }
  });

  it('an accepted native switch (true) never also opens the picker', async () => {
    const log: string[] = [];
    const { bridge } = spyBridge({
      profileCount: () => 2,
      switchToNextProfile: () => { log.push('switchToNextProfile'); return true; },
      openProfileSwitcher: () => { log.push('openProfileSwitcher'); },
    });
    click(makeTopNav({ authOptions: { ...GATEWAY } }, { VoiceInboxNative: bridge }).profileChip()!);
    await flush();
    assert.deepEqual(log, ['switchToNextProfile']);
  });

  it('two profiles but no switchToNextProfile => the picker', async () => {
    assert.deepEqual(await tap({ profileCount: () => 2, switchToNextProfile: undefined }), ['openProfileSwitcher']);
  });

  it('three profiles => the picker, never the direct switch', async () => {
    assert.deepEqual(await tap({ profileCount: () => 3 }), ['openProfileSwitcher']);
  });

  it('one profile => signIn (learns the gateway directory)', async () => {
    assert.deepEqual(await tap({ profileCount: () => 1 }), ['signIn']);
  });

  it('no profileCount => signIn; a throwing bridge call never escapes the tap', async () => {
    assert.deepEqual(await tap({ profileCount: undefined }), ['signIn']);
    const { bridge } = spyBridge({ profileCount: () => { throw new Error('boom'); } });
    const chip = makeTopNav({ authOptions: { ...GATEWAY } }, { VoiceInboxNative: bridge }).profileChip()!;
    assert.doesNotThrow(() => click(chip));
    await flush();
  });
});

describe('About — Add a profile', () => {
  function about(state: Record<string, unknown>, win: Record<string, unknown>): FakeEl {
    const factory = new Function('h', 'state', 'window', 'location', 'SHELL_VERSION', 'renderSettingsBody',
      `${adapterBlock()}\n${sliceFn('settingsAboutPane')}\n; return settingsAboutPane;`);
    // renderSettingsBody: the adapter's async re-render callback — the pane's
    // profileCount read passes it as nativeSyncValue's onAnswer, so an absent
    // identifier would throw inside the pane's try and read as count 0.
    return (factory(makeEl, state, win, { origin: 'http://127.0.0.1:8995' }, 'v247', () => {}) as () => FakeEl)();
  }
  const opts = { authOptions: { gatewayUrl: null, instanceId: null, via: null }, meRole: null };
  const buttonIn = (root: FakeEl, label: string) => walk(root).find((e) => e.tag === 'button' && textOf(e) === label);

  const gw = { authOptions: GATEWAY, meRole: null };

  it('one adopted profile + signIn + gateway => an Add a profile button that calls signIn()', () => {
    const { bridge, calls } = spyBridge({ profileCount: () => 1 });
    const pane = about(gw, { VoiceInboxNative: bridge });
    assert.ok(walk(pane).some((e) => e.tag === 'h3' && textOf(e) === 'Profiles'));
    const btn = buttonIn(pane, 'Add a profile');
    assert.ok(btn, 'the Add a profile button renders');
    click(btn!);
    assert.deepEqual(calls, ['signIn']);
  });

  it('one profile + signIn but NO gateway => no Add a profile (same gate as the chip)', () => {
    const { bridge } = spyBridge({ profileCount: () => 1 });
    assert.equal(buttonIn(about(opts, { VoiceInboxNative: bridge }), 'Add a profile'), undefined);
  });

  it('a throwing profileCount never escapes the About pane', () => {
    const { bridge } = spyBridge({ profileCount: () => { throw new Error('bridge down'); } });
    let pane: FakeEl | undefined;
    assert.doesNotThrow(() => { pane = about(gw, { VoiceInboxNative: bridge }); });
    assert.equal(buttonIn(pane!, 'Add a profile'), undefined);
    assert.equal(buttonIn(pane!, 'Switch profile'), undefined);
  });

  it('more than one profile keeps Switch profile and shows no Add a profile', () => {
    const { bridge, calls } = spyBridge({ profileCount: () => 2 });
    const pane = about(opts, { VoiceInboxNative: bridge });
    assert.equal(buttonIn(pane, 'Add a profile'), undefined);
    click(buttonIn(pane, 'Switch profile')!);
    assert.deepEqual(calls, ['openProfileSwitcher']);
  });

  it('one profile without signIn, or no bridge, shows no Add a profile', () => {
    const { bridge } = spyBridge({ profileCount: () => 1, signIn: undefined });
    assert.equal(buttonIn(about(opts, { VoiceInboxNative: bridge }), 'Add a profile'), undefined);
    assert.equal(buttonIn(about(opts, {}), 'Add a profile'), undefined);
  });
});

describe('instance_label — authenticated /me only', () => {
  async function fetchWith(body: unknown): Promise<Record<string, unknown>> {
    const state: Record<string, unknown> = { authOptions: { gatewayUrl: null, instanceId: null, via: null } };
    const factory = new Function('state', 'fetch', 'API', 'AUTH_OPTIONS_TIMEOUT_MS',
      `${sliceFn('fetchAuthOptions')}
; return fetchAuthOptions;`);
    const fetchFn = async () => ({ ok: true, json: async () => body });
    await (factory(state, fetchFn, '/api/v1', 8000) as () => Promise<void>)();
    return state['authOptions'] as Record<string, unknown>;
  }

  it('fetchAuthOptions never stores a label, even if a server sent one', async () => {
    const out = await fetchWith({ ok: true, gateway_url: 'https://gw.example', instance_id: 'pc', instance_label: 'Work', via: 'direct' });
    assert.equal('instance_label' in out, false);
  });

  it('boot stores /me instance_label into state.meInstanceLabel (null when absent)', () => {
    const boot = sliceFn('boot');
    assert.match(boot, /state\.meInstanceLabel = me && typeof me\.instance_label === 'string' && me\.instance_label \? me\.instance_label : null/);
  });
});

describe('profile chip — settings right slot', () => {
  function slot(state: Record<string, unknown>) {
    const noop = () => makeEl('i', null);
    const stubs = ['loadKb', 'navigate', 'refreshSystemStatus', 'openCommandsSheet', 'confirmSignOut',
      'gaugeIcon', 'bookIcon', 'commandIcon', 'exitIcon', 'settingsAnyOff', 'settingsResetAll', 'loadSettings', 'reloadIcon'];
    const body = `${adapterBlock()}
${sliceFn('profileChip')}
${sliceFn('topNavActions')}
${sliceFn('settingsRightSlot')}
; return settingsRightSlot;`;
    const factory = new Function('h', 'state', 'window', ...stubs, body);
    return (factory(makeEl, state, { VoiceInboxNative: spyBridge().bridge },
      () => {}, () => {}, () => {}, () => {}, () => {}, noop, noop, noop, noop, () => false, () => {}, () => {}, noop) as () => FakeEl)();
  }
  it('chip present in every settings view, both before and after the models are cached', () => {
    for (const subview of ['index', 'models', 'about', 'health']) {
      for (const models of [null, [{ id: 'cli' }]]) {
        const bar = slot({ authOptions: { ...GATEWAY }, settingsModels: models, settingsSubview: subview, settingsError: null });
        assert.equal(chipsIn(bar).length, 1, `subview ${subview}, models ${models ? 'cached' : 'null'}`);
        if (models) assert.ok(walk(bar).some((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Refresh'), 'refresh stays next to the chip');
      }
    }
  });
});

describe('doSignOut — account-scoped caches', () => {
  it('clears the System feeds, the cached settings models and the /me label', () => {
    const state: Record<string, unknown> = { settingsModels: [{ id: 'x' }], meInstanceLabel: 'Work' };
    const feeds = { status: { a: 1 }, attention: [{ id: 'z' }], activity: [{ id: 'y' }] };
    const calls: string[] = [];
    const seq: Record<string, number> = { status: 0, attention: 0, activity: 0 };
    const busy: Record<string, boolean> = { status: true, attention: true, activity: false };
    const factory = new Function('state', 'systemFeeds', 'systemFeedSeq', 'systemFeedBusy', 'clearSession', 'showLogin', `${sliceFn('doSignOut')}
; return doSignOut;`);
    (factory(state, feeds, seq, busy, () => calls.push('clear'), (m: string) => calls.push('login:' + m)) as () => void)();
    assert.deepEqual(seq, { status: 1, attention: 1, activity: 1 }, 'every in-flight feed request is invalidated');
    assert.deepEqual(busy, { status: false, attention: false, activity: false });
    assert.deepEqual(feeds, { status: null, attention: null, activity: null });
    assert.equal(state['settingsModels'], null);
    assert.equal(state['meInstanceLabel'], null);
    assert.deepEqual(calls, ['clear', 'login:Signed out.']);
  });
});
