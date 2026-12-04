/**
 * WP-4-toggle (2026-10-31 dictation-bubble-briefs) — the PWA settings toggle for
 * the dictation bubble.
 *
 * Source-pin/vm style per repo conventions: slice the REAL settingsDictationBubbleRow
 * and settingsSwitch from public/app.js and drive them with a fake h() — the
 * shell-parity pins are proven by the bump's own suite failures (a half-done
 * bump trips parity pins, never bad pins).
 *
 * Can-fail proof (before trusting any pass): invert the bridge-presence gate once
 * (row shows in a plain browser), prove the test goes red, revert, re-run green.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, beforeEach, afterEach } from 'node:test';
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

/** The whole U-AND-ADAPTER block (vi-native-adapter:BEGIN..END), verbatim.
 *  settingsDictationBubbleRow drives the bridge only through the adapter
 *  helpers, so its sandbox carries the REAL adapter block — not a
 *  re-implementation of its semantics. */
function adapterBlock(): string {
  const begin = APP_SRC.indexOf('/* vi-native-adapter:BEGIN */');
  const end = APP_SRC.indexOf('/* vi-native-adapter:END */');
  assert.ok(begin !== -1 && end !== -1 && end > begin, 'vi-native-adapter block not found in public/app.js');
  return APP_SRC.slice(begin, end + '/* vi-native-adapter:END */'.length);
}

/** Minimal fake h(): enough of the app's element builder for the settings
 *  row — props copied onto the node (onclick/aria/title usable), children
 *  kept in order, setAttribute + textContent + appendChild live. */
function fakeH(tag: string, props: Record<string, unknown> = {}, ...children: unknown[]): FakeNode {
  const el: FakeNode = {
    tag,
    props: { ...props },
    children: [],
    textContent: '',
    setAttribute(name: string, v: unknown) { this.props[name] = v; },
    appendChild(child: FakeNode) { this.children.push(child); return child; },
  };
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v as string;
    else if (k === 'id') el.id = v as string;
    else (el as unknown as Record<string, unknown>)[k] = v;
  }
  for (const c of children) if (c !== null && c !== undefined) el.children.push(c);
  // DOM semantics: an element whose children are all text has that text as
  // its textContent (the real h() builds spans of label strings).
  if (el.children.length && el.children.every((c) => typeof c === 'string')) {
    el.textContent = (el.children as string[]).join('');
  }
  return el;
}

interface FakeNode {
  tag: string;
  props: Record<string, unknown>;
  children: unknown[];
  className?: string;
  id?: string;
  textContent: string;
  setAttribute(name: string, v: unknown): void;
  [key: string]: unknown;
}

function walk(el: unknown, className: string): FakeNode | null {
  if (!el || typeof el !== 'object') return null;
  const n = el as FakeNode;
  if (typeof n.className === 'string' && n.className.split(/\s+/).includes(className)) return n;
  for (const c of n.children || []) {
    const hit = walk(c, className);
    if (hit) return hit;
  }
  return null;
}

function findByClass(el: unknown, className: string): FakeNode[] {
  const results: FakeNode[] = [];
  if (!el || typeof el !== 'object') return results;
  const n = el as FakeNode;
  if (typeof n.className === 'string' && n.className.split(/\s+/).includes(className)) results.push(n);
  for (const c of n.children || []) results.push(...findByClass(c, className));
  return results;
}

function getTextContent(el: unknown): string {
  if (!el || typeof el !== 'object') return '';
  const n = el as FakeNode;
  if (typeof n.textContent === 'string' && n.textContent) return n.textContent;
  let s = '';
  for (const c of n.children || []) s += getTextContent(c);
  return s;
}

function makeFactory() {
  return new Function(
    'h', 'state', 'settingsSwitch', 'renderSettingsBody',
    adapterBlock() + '\n' + sliceFn(APP_SRC, 'settingsDictationBubbleRow') + '\n; return { settingsDictationBubbleRow };'
  );
}

/** The adapter's setter path resolves on a promise (2.0.5 ticket semantics —
 *  identical end state on the 2.0.4 sync path), so the hint push and the
 *  re-render land on a microtask. A tap test awaits this flush before it
 *  asserts. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function makeMockSwitch() {
  return (on: boolean, fn: () => void) =>
    fakeH('button', { class: 'settings-switch', 'aria-pressed': on ? 'true' : 'false', onclick: fn }, on ? 'on' : 'off');
}

describe('WP-4-toggle - dictation bubble settings row', () => {
  let originalVoiceInboxNative: any;

  beforeEach(() => {
    originalVoiceInboxNative = (globalThis as any).window?.VoiceInboxNative;
    (globalThis as any).window = { ...((globalThis as any).window || {}) };
  });

  afterEach(() => {
    if (originalVoiceInboxNative !== undefined) {
      (globalThis as any).window.VoiceInboxNative = originalVoiceInboxNative;
    } else {
      delete (globalThis as any).window.VoiceInboxNative;
    }
  });

  it('row is ABSENT without window.VoiceInboxNative', () => {
    delete (globalThis as any).window.VoiceInboxNative;
    const factory = makeFactory();
    const state = { settingsHints: [] };
    const { settingsDictationBubbleRow } = factory(fakeH, state, makeMockSwitch(), () => {}) as { settingsDictationBubbleRow: () => FakeNode | null };

    const row = settingsDictationBubbleRow();
    assert.equal(row, null, 'row must be null when VoiceInboxNative is absent');
  });

  it('row is ABSENT when VoiceInboxNative exists but dictationBubbleEnabled is not a function', () => {
    (globalThis as any).window.VoiceInboxNative = { otherMethod: () => true };
    const factory = makeFactory();
    const state = { settingsHints: [] };
    const { settingsDictationBubbleRow } = factory(fakeH, state, makeMockSwitch(), () => {}) as { settingsDictationBubbleRow: () => FakeNode | null };

    const row = settingsDictationBubbleRow();
    assert.equal(row, null, 'row must be null when dictationBubbleEnabled is missing');
  });

  it('row is PRESENT with a stub bridge exposing dictationBubbleEnabled and setDictationBubbleEnabled', () => {
    let enabled = false;
    (globalThis as any).window.VoiceInboxNative = {
      dictationBubbleEnabled: () => enabled,
      setDictationBubbleEnabled: (on: boolean) => { enabled = on; return on; },
    };
    const factory = makeFactory();
    const state = { settingsHints: [] };
    const { settingsDictationBubbleRow } = factory(fakeH, state, makeMockSwitch(), () => {}) as { settingsDictationBubbleRow: () => FakeNode | null };

    const row = settingsDictationBubbleRow();
    assert.ok(row, 'row must be present when bridge is available');
    assert.ok(row.className?.includes('dictation-bubble-row'), 'row has dictation-bubble-row class');

    // Check title and sub copy (exact from spec)
    const titleEl = findByClass(row, 'dictation-bubble-title')[0];
    const subEl = findByClass(row, 'dictation-bubble-sub')[0];
    assert.ok(titleEl, 'title element exists');
    assert.equal(titleEl.textContent, 'Dictation bubble');
    assert.ok(subEl, 'sub element exists');
    assert.equal(subEl.textContent, 'Floating mic button you can use while typing in other apps');

    // Check toggle exists and reflects initial state (off)
    const switchEl = findByClass(row, 'settings-switch')[0];
    assert.ok(switchEl, 'toggle switch exists');
    assert.equal(switchEl.props['aria-pressed'], 'false', 'switch shows off initially');
  });

  it('tap calls setDictationBubbleEnabled(true) and renders the RETURNED state', async () => {
    let enabled = false;
    let lastCalledWith: boolean | null = null;
    (globalThis as any).window.VoiceInboxNative = {
      dictationBubbleEnabled: () => enabled,
      setDictationBubbleEnabled: (on: boolean) => { lastCalledWith = on; enabled = on; return on; },
    };
    const factory = makeFactory();
    const state = { settingsHints: [] };
    const { settingsDictationBubbleRow } = factory(fakeH, state, makeMockSwitch(), () => {}) as { settingsDictationBubbleRow: () => FakeNode | null };

    // Initial render (off)
    let row = settingsDictationBubbleRow();
    let switchEl = findByClass(row, 'settings-switch')[0];
    assert.equal(switchEl.props['aria-pressed'], 'false');

    // Tap the switch - this calls the onclick which calls setDictationBubbleEnabled(true)
    const onclick = switchEl.props.onclick as () => void;
    assert.ok(typeof onclick === 'function', 'switch has onclick handler');
    onclick();
    await flush();

    // Re-render from returned state
    row = settingsDictationBubbleRow();
    switchEl = findByClass(row, 'settings-switch')[0];
    assert.equal(switchEl.props['aria-pressed'], 'true', 'switch shows on after successful toggle');
    assert.equal(lastCalledWith, true, 'setDictationBubbleEnabled was called with true');
    assert.equal(enabled, true, 'internal state reflects the returned value');
  });

  it('tap off calls setDictationBubbleEnabled(false) and renders the RETURNED state', async () => {
    let enabled = true;
    let lastCalledWith: boolean | null = null;
    (globalThis as any).window.VoiceInboxNative = {
      dictationBubbleEnabled: () => enabled,
      setDictationBubbleEnabled: (on: boolean) => { lastCalledWith = on; enabled = on; return on; },
    };
    const factory = makeFactory();
    const state = { settingsHints: [] };
    const { settingsDictationBubbleRow } = factory(fakeH, state, makeMockSwitch(), () => {}) as { settingsDictationBubbleRow: () => FakeNode | null };

    // Initial render (on)
    let row = settingsDictationBubbleRow();
    let switchEl = findByClass(row, 'settings-switch')[0];
    assert.equal(switchEl.props['aria-pressed'], 'true');

    // Tap the switch to turn off
    const onclick = switchEl.props.onclick as () => void;
    onclick();
    await flush();

    // Re-render from returned state
    row = settingsDictationBubbleRow();
    switchEl = findByClass(row, 'settings-switch')[0];
    assert.equal(switchEl.props['aria-pressed'], 'false', 'switch shows off after successful toggle');
    assert.equal(lastCalledWith, false, 'setDictationBubbleEnabled was called with false');
    assert.equal(enabled, false, 'internal state reflects the returned value');
  });

  it('hint appears on a false-when-on return (overlay permission denied)', async () => {
    let enabled = false;
    (globalThis as any).window.VoiceInboxNative = {
      dictationBubbleEnabled: () => enabled,
      setDictationBubbleEnabled: (on: boolean) => {
        // Simulate overlay permission denied: operator asked for on, but setter returns false
        if (on) return false;
        enabled = false;
        return false;
      },
    };
    const factory = makeFactory();
    const state = { settingsHints: [] };
    const { settingsDictationBubbleRow } = factory(fakeH, state, makeMockSwitch(), () => {}) as { settingsDictationBubbleRow: () => FakeNode | null };

    // Initial render (off)
    let row = settingsDictationBubbleRow();
    assert.ok(!findByClass(row, 'dictation-bubble-hint').length, 'no hint initially');

    // Tap to turn on - setter returns false (permission denied)
    const switchEl = findByClass(row, 'settings-switch')[0];
    const onclick = switchEl.props.onclick as () => void;
    onclick();
    await flush();

    // Re-render - hint should appear
    row = settingsDictationBubbleRow();
    const hintEls = findByClass(row, 'dictation-bubble-hint');
    assert.equal(hintEls.length, 1, 'hint appears when setter returns false for on-request');
    assert.equal(getTextContent(hintEls[0]), "Allow 'Display over other apps' first", 'hint has exact spec copy');

    // The switch should still show OFF (returned value was false)
    const switchEl2 = findByClass(row, 'settings-switch')[0];
    assert.equal(switchEl2.props['aria-pressed'], 'false', 'switch stays off when setter returns false');
  });

  it('hint disappears when setter succeeds after a previous failure', async () => {
    let enabled = false;
    let allowOn = false;
    (globalThis as any).window.VoiceInboxNative = {
      dictationBubbleEnabled: () => enabled,
      setDictationBubbleEnabled: (on: boolean) => {
        if (on && !allowOn) return false; // first attempt fails
        enabled = on;
        return on; // subsequent attempts succeed
      },
    };
    const factory = makeFactory();
    const state = { settingsHints: [] };
    const { settingsDictationBubbleRow } = factory(fakeH, state, makeMockSwitch(), () => {}) as { settingsDictationBubbleRow: () => FakeNode | null };

    // First tap - fails
    let row = settingsDictationBubbleRow();
    let switchEl = findByClass(row, 'settings-switch')[0];
    let onclick = switchEl.props.onclick as () => void;
    onclick();
    await flush();

    row = settingsDictationBubbleRow();
    assert.ok(findByClass(row, 'dictation-bubble-hint').length, 'hint shows after failure');

    // Now allow success
    allowOn = true;

    // Second tap - succeeds
    row = settingsDictationBubbleRow();
    switchEl = findByClass(row, 'settings-switch')[0];
    onclick = switchEl.props.onclick as () => void;
    onclick();
    await flush();

    row = settingsDictationBubbleRow();
    assert.equal(findByClass(row, 'dictation-bubble-hint').length, 0, 'hint disappears after success');
    const switchEl2 = findByClass(row, 'settings-switch')[0];
    assert.equal(switchEl2.props['aria-pressed'], 'true', 'switch shows on after success');
  });

  it('no new top-level browser API call (guarded-init rule) — the slice uses only existing patterns', () => {
    // The sliceFn approach only executes what's in the source. This test
    // ensures the slice doesn't crash (which would indicate a new API call
    // not handled by the sandbox). The real guarded-init check is the
    // read-state sandbox in src/tests/read-state.test.ts which stubs window
    // WITHOUT matchMedia — a bare call would throw at eval time.
    const factory = makeFactory();
    const state = { settingsHints: [] };
    const { settingsDictationBubbleRow } = factory(fakeH, state, makeMockSwitch(), () => {}) as { settingsDictationBubbleRow: () => FakeNode | null };

    // No VoiceInboxNative - should return null without throwing
    delete (globalThis as any).window.VoiceInboxNative;
    assert.equal(settingsDictationBubbleRow(), null);

    // With VoiceInboxNative but no dictationBubbleEnabled - should return null
    (globalThis as any).window.VoiceInboxNative = { other: () => {} };
    assert.equal(settingsDictationBubbleRow(), null);

    // Full stub - should render without throwing
    (globalThis as any).window.VoiceInboxNative = {
      dictationBubbleEnabled: () => false,
      setDictationBubbleEnabled: (on: boolean) => on,
    };
    const row = settingsDictationBubbleRow();
    assert.ok(row !== null, 'renders with full stub');
  });

  it('shell-parity pins: SHELL_VERSION in app.js matches SHELL_CACHE in sw.js', () => {
    // This is a source-level pin — the bump's own suite failures (app-steer-default
    // etc.) prove the bump is complete. Here we just assert the versions are
    // in sync in the source files.
    const appVersionMatch = /const SHELL_VERSION = 'v(\d+)';/.exec(APP_SRC);
    assert.ok(appVersionMatch, 'SHELL_VERSION found in app.js');
    const appVersion = appVersionMatch[1];

    const swSrc = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');
    const swVersionMatch = /const SHELL_CACHE = 'voice-inbox-shell-v(\d+)';/.exec(swSrc);
    assert.ok(swVersionMatch, 'SHELL_CACHE found in sw.js');
    const swVersion = swVersionMatch[1];

    assert.equal(appVersion, swVersion, `SHELL_VERSION (v${appVersion}) must equal SHELL_CACHE (v${swVersion})`);
  });
});