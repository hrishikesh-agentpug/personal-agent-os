/**
 * VI-PLAY-STOP (2026-10-08) — voice recording playback: a real stop control
 * and back-nav cleanup.
 *
 * REAL functions sliced from public/app.js and run against a fake DOM (the
 * steer-queue-ui.test.ts idiom: execute the REAL source, never a hand copy).
 *
 * What the spec pins:
 *   a. Tapping "Stop" on a playing recording STOPS it (pause + map entry
 *      deleted + blob URL revoked + button restored) — before the fix the
 *      same tap RE-FETCHED and replayed from the beginning.
 *   b. Any view transition out of the conversation detail (renderView, the
 *      funnel every navigation including the hardware back/popstate goes
 *      through) stops every live playback; re-rendering the SAME
 *      conversation keeps it.
 *   c. `ended` cleans the map (spec item 3).
 *   d. Source pins: showLogin wiring (not sliceable cheaply — its body drags
 *      in the whole pairing form), shell bump completeness.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const SW_SRC = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');

/** sliceFn + the async walk-back (harness rule 1 — see steer-queue-ui.test.ts). */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  attrsMap: Map<string, string>;
  children: unknown[];
  handlers: Record<string, ((e?: unknown) => void)[]>;
  disabled: boolean;
  textContent: string;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  addEventListener(k: string, fn: (e?: unknown) => void): void;
  click(): void;
  replaceChildren(...kids: unknown[]): void;
}

function makeH() {
  const el = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl => {
    const node: FakeEl = {
      tag,
      attrs: attrs ?? {},
      attrsMap: new Map(),
      children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
      handlers: {},
      disabled: false,
      textContent: '',
      setAttribute(k: string, v: string) { node.attrsMap.set(k, String(v)); },
      getAttribute(k: string) { return node.attrsMap.has(k) ? String(node.attrsMap.get(k)) : null; },
      addEventListener(k: string, fn: (e?: unknown) => void) { (node.handlers[k] ??= []).push(fn); },
      click() { for (const fn of node.handlers.click ?? []) fn(); },
      replaceChildren(...kids: unknown[]) { node.children = kids.flat(Infinity).filter((c) => c !== null && c !== undefined); },
    };
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (v === null || v === undefined || v === false) continue;
      node.setAttribute(k, v === true ? '' : String(v));
    }
    return node;
  };
  return el;
}

function textOf(node: unknown): string {
  let out = '';
  const walk = (n: unknown) => {
    if (n === null || n === undefined) return;
    if (typeof n !== 'object') { out += String(n); return; }
    const kids = (n as FakeEl).children;
    if (!Array.isArray(kids)) { out += String((n as FakeEl).textContent ?? ''); return; }
    for (const c of kids) walk(c);
  };
  walk(node);
  return out;
}

/** Fake HTMLAudioElement: records play/pause, fires onplay/onpause/onended. */
class FakeAudio {
  paused = true;
  onplay: (() => void) | null = null;
  onpause: (() => void) | null = null;
  onended: (() => void) | null = null;
  errorHandlers: (() => void)[] = [];
  playCount = 0;
  src = '';
  async play() { this.paused = false; this.playCount++; if (this.onplay) this.onplay(); }
  pause() { this.paused = true; if (this.onpause) this.onpause(); }
  addEventListener(kind: string, fn: () => void) { if (kind === 'error') this.errorHandlers.push(fn); }
}

type AudioCtor = new (url: string) => FakeAudio;

const STOP_AUDIO_FOR_SLICE = sliceFn(APP_SRC, 'stopAudioFor');
const STOP_ALL_AUDIO_SLICE = sliceFn(APP_SRC, 'stopAllAudio');

/** Compiles the REAL audioPlayer + stopAudioFor + stopAllAudio against stubs.
 *  `revoked` collects every URL.revokeObjectURL call; `created` every
 *  FakeAudio constructed; `fetchImpl` overrides the fetch stub (for the
 *  in-flight-fetch race test). */
function makeAudioSandbox(fetchImpl?: (taskId: string) => Promise<string>) {
  const revoked: string[] = [];
  const notices: string[] = [];
  const created: FakeAudio[] = [];
  class TrackedAudio extends FakeAudio {
    constructor(url: string) { super(); (this as unknown as { src: string }).src = url; created.push(this); }
  }
  const factory = new Function(
    'h', 'Audio', 'URL', 'playIcon', 'stopIcon', 'showNotice', 'fetchAudioUrl', 'ApiError',
    'const audioPlayerState = new Map();\n' +
    STOP_AUDIO_FOR_SLICE + '\n' + STOP_ALL_AUDIO_SLICE + '\n' + sliceFn(APP_SRC, 'audioPlayer') +
    '\nreturn { audioPlayer, stopAudioFor, stopAllAudio, audioPlayerState };',
  );
  const api = factory(
    makeH(),
    TrackedAudio as unknown as AudioCtor,
    { revokeObjectURL: (u: string) => revoked.push(u) },
    () => ({ icon: 'play' }),
    () => ({ icon: 'stop' }),
    (m: string) => notices.push(m),
    fetchImpl ?? (async (taskId: string) => 'blob:fake-' + taskId),
    class { status = 0; constructor(public message: string) {} },
  ) as { audioPlayer: (t: string) => FakeEl; stopAudioFor: (t: string) => void; stopAllAudio: () => void; audioPlayerState: Map<string, any> };
  return { ...api, revoked, notices, created };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('VI-PLAY-STOP — recording stop control + back-nav cleanup', () => {
  it('PS1: tapping Play shows a stop control (icon + aria-label)', async () => {
    const sb = makeAudioSandbox();
    const btn = sb.audioPlayer('t1');
    assert.equal(btn.getAttribute('aria-label'), 'Play recording');
    btn.click();
    await tick(); await tick();
    assert.equal(sb.audioPlayerState.size, 1, 'playing recording is tracked in the map');
    assert.equal(btn.getAttribute('aria-label'), 'Stop playback', 'playing state flips the aria-label');
    assert.match(textOf(btn), /Stop/, 'playing state shows the Stop label');
  });

  it('PS2: tapping Stop pauses, deletes the map entry, revokes the URL and restores the button — never replays', async () => {
    const sb = makeAudioSandbox();
    const btn = sb.audioPlayer('t1');
    btn.click();
    await tick(); await tick();
    const entry = sb.audioPlayerState.get('t1');
    assert.ok(entry, 'playback started');
    const audio: FakeAudio = entry.audio;
    assert.equal(audio.playCount, 1);
    btn.click(); // the "Stop"-labelled tap
    assert.equal(audio.paused, true, 'stop pauses the audio');
    assert.equal(audio.playCount, 1, 'stop never re-fetches + replays (the pre-fix bug: playCount became 2)');
    assert.equal(sb.audioPlayerState.has('t1'), false, 'map entry deleted');
    assert.deepEqual(sb.revoked, ['blob:fake-t1'], 'blob URL revoked');
    assert.equal(btn.getAttribute('aria-label'), 'Play recording', 'button restored to idle');
    assert.match(textOf(btn), /Play recording/, 'button label restored');
  });

  it('PS3: `ended` cleans the map, revokes the URL and restores the button', async () => {
    const sb = makeAudioSandbox();
    const btn = sb.audioPlayer('t1');
    btn.click();
    await tick(); await tick();
    const audio: FakeAudio = sb.audioPlayerState.get('t1').audio;
    audio.onended!();
    assert.equal(sb.audioPlayerState.has('t1'), false, 'ended deletes the map entry');
    assert.deepEqual(sb.revoked, ['blob:fake-t1'], 'ended revokes the blob URL');
    assert.equal(btn.getAttribute('aria-label'), 'Play recording', 'ended restores the button');
  });

  it('PS4: navigating away from the conversation stops every live playback (back-nav cleanup)', () => {
    const state: any = { view: 'conversation', conversationId: 'c1', awaitRoute: null };
    const factory = new Function(
      'h', 'state', 'URL', 'stopSystemPolling', 'stopLiveWatch',
      'showList', 'showTriage', 'showConversation', 'showSystem', 'showArchive', 'showKb', 'showSettings', 'showLogin',
      'perfNow', 'passwordsHideAll',
      'let perfOpen = null;\n' +
      'const audioPlayerState = new Map();\n' +
      STOP_AUDIO_FOR_SLICE + '\n' + STOP_ALL_AUDIO_SLICE + '\n' + sliceFn(APP_SRC, 'renderView') +
      '\nreturn { renderView, audioPlayerState };',
    );
    const revoked: string[] = [];
    const api = factory(
      makeH(), state, { revokeObjectURL: (u: string) => revoked.push(u) }, () => {}, () => {},
      () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {},
      () => 0, () => {},
    ) as { renderView: (v: string, id: string | null) => void; audioPlayerState: Map<string, any> };
    const audio: FakeAudio = Object.assign(new FakeAudio(), { paused: false });
    api.audioPlayerState.set('t1', { audio, objectUrl: 'blob:nav', restore: () => {} });
    api.renderView('list', null); // the back button's destination
    assert.equal(audio.paused, true, 'nav away pauses the audio');
    assert.equal(api.audioPlayerState.size, 0, 'nav away drops every playback entry');
    assert.deepEqual(revoked, ['blob:nav'], 'nav away revokes the blob URL');
  });

  it('PS5: re-rendering the SAME conversation keeps its playback; a different conversation stops it', () => {
    const state: any = { view: 'conversation', conversationId: 'c1', awaitRoute: null };
    const factory = new Function(
      'h', 'state', 'URL', 'stopSystemPolling', 'stopLiveWatch',
      'showList', 'showTriage', 'showConversation', 'showSystem', 'showArchive', 'showKb', 'showSettings', 'showLogin',
      'perfNow', 'passwordsHideAll',
      'let perfOpen = null;\n' +
      'const audioPlayerState = new Map();\n' +
      STOP_AUDIO_FOR_SLICE + '\n' + STOP_ALL_AUDIO_SLICE + '\n' + sliceFn(APP_SRC, 'renderView') +
      '\nreturn { renderView, audioPlayerState };',
    );
    const revoked: string[] = [];
    const api = factory(
      makeH(), state, { revokeObjectURL: (u: string) => revoked.push(u) }, () => {}, () => {},
      () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {},
      () => 0, () => {},
    ) as { renderView: (v: string, id: string | null) => void; audioPlayerState: Map<string, any> };
    const playing = Object.assign(new FakeAudio(), { paused: false });
    api.audioPlayerState.set('t1', { audio: playing, objectUrl: 'blob:same', restore: () => {} });
    api.renderView('conversation', 'c1'); // same conversation re-render
    assert.equal(api.audioPlayerState.size, 1, 'same-conversation re-render must NOT stop playback');
    assert.equal(playing.paused, false);
    api.renderView('conversation', 'c2'); // a different conversation
    assert.equal(api.audioPlayerState.size, 0, 'a different conversation stops the old playback');
    assert.equal(playing.paused, true);
    assert.deepEqual(revoked, ['blob:same']);
  });

  it('PS7: a play tap whose blob fetch is still in flight when the user navigates away must never start playback', async () => {
    let resolveFetch: (url: string) => void = () => {};
    const sb = makeAudioSandbox(() => new Promise<string>((res) => { resolveFetch = res; }));
    const btn = sb.audioPlayer('t1');
    btn.click(); // handler is now awaiting the (pending) fetch
    await tick();
    assert.ok(sb.audioPlayerState.has('t1'), 'the in-flight tap holds a claim in the map');
    // The user navigates away: renderView's stopAllAudio() empties the map —
    // the claim is deleted — and THEN the fetch resolves.
    sb.audioPlayerState.delete('t1');
    resolveFetch('blob:late');
    await tick(); await tick();
    assert.equal(sb.created.length, 0, 'no Audio element is ever constructed after the nav');
    assert.equal(sb.audioPlayerState.has('t1'), false, 'no map entry is created after the nav');
    assert.deepEqual(sb.revoked, ['blob:late'], 'the fetched blob URL is discarded (revoked), never played');
    assert.equal(btn.getAttribute('aria-label'), 'Play recording', 'button is back to idle');
  });

  it('PS6 (source pins): showLogin wiring, the stop tap, and the complete shell bump', () => {
    // showLogin is reached directly on session expiry/sign-out (bypasses renderView)
    const loginBody = APP_SRC.slice(APP_SRC.indexOf('function showLogin('));
    assert.match(loginBody, /stopAllAudio\(\);/, 'showLogin must stop live playback');
    // every `ended` handler routes through the shared cleanup (spec item 3)
    const endedWires = APP_SRC.match(/onended = \(\) => stopAudioFor\(taskId\)/g) ?? [];
    assert.equal(endedWires.length, 2, 'both audioPlayer branches wire ended -> stopAudioFor');
    // renderView + audioPlayer call the shared cleanup
    assert.match(sliceFn(APP_SRC, 'renderView'), /stopAllAudio\(\);/, 'renderView carries the nav cleanup');
    assert.match(sliceFn(APP_SRC, 'audioPlayer'), /stopAudioFor\(taskId\)/, 'audioPlayer routes through the shared cleanup');
    // COMPLETE shell bump: app.js SHELL_VERSION == sw.js SHELL_CACHE, and a v129 changelog line exists
    const appVersion = /const SHELL_VERSION = '(v\d+)'/.exec(APP_SRC)?.[1];
    const swVersion = /const SHELL_CACHE = 'voice-inbox-shell-(v\d+)'/.exec(SW_SRC)?.[1];
    assert.ok(appVersion && swVersion, 'both shell version constants present');
    assert.equal(appVersion, swVersion, 'SHELL_VERSION parity');
    assert.match(SW_SRC, new RegExp('// ' + appVersion + ':'), 'sw.js changelog line for the new version');
  });
});
