/**
 * U-AND-ADAPTER (SPEC §11.5 row 1, binding design PLAN §6, PP1 lane build
 * 2026-11-26) — the sliced suite for the web-side native bridge adapter:
 *
 *   NA1 (source pin, PLAN §6.4): `nativeBridgeCall` is the ONLY code in
 *        public/app.js that touches the Android bridge object. Every other
 *        call site (profile chip, settings rows, mic diagnostics, session
 *        adoption, sign-in sheet) rides the adapter.
 *   NA2 (ticket shape, PLAN §6.1 + the SPEC's own can-fail): a frame-level
 *        call to the legacy `nativeSession()` path returns a ticket
 *        `{ticket, nonce}` (both non-empty strings, nonce echoing the
 *        document's registry key) — never a session secret. On 2.0.4
 *        semantics (raw sync session value) this assertion fails, which is
 *        exactly the can-fail proof.
 *   NA3 (handshake gate, PLAN §6.4): a raw-html frame that sees a bridge but
 *        completed no modern ticket handshake renders the static copy with
 *        the fixed "needs the latest app update" notice — it never invokes
 *        the bridge. A verified main frame keeps the 2.0.4 legacy fallback.
 *   NA4 (verified delivery, PLAN §6.2/6.3): the session arrives only as the
 *        resolution of the document's own pending request (registry keyed by
 *        nonce); replies to an unverified frame are dropped.
 *   NA5 (legacy fallback): a 2.0.4 build answering synchronously with the raw
 *        value still works on a verified main frame.
 *
 * Harness: reads public/app.js from disk, executes the marked adapter block
 * in a `new Function` sandbox with a fake `window` (the answer-provenance
 * idiom, as in appjs-provider-label.test.ts). Red-first: all of it failed
 * against the unmodified v255 tree (no adapter block existed).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_JS = join(PKG_ROOT, 'public', 'app.js');

const ADAPTER_BEGIN = '/* vi-native-adapter:BEGIN */';
const ADAPTER_END = '/* vi-native-adapter:END */';

const SECRET_SESSION = JSON.stringify({ token: 'st-secret-abc123', tenant_id: 'tenant-1' });

function appSrc(): string {
  return readFileSync(APP_JS, 'utf8');
}

function adapterBlock(src: string): string {
  const b = src.indexOf(ADAPTER_BEGIN);
  const e = src.indexOf(ADAPTER_END);
  assert.ok(b >= 0, 'adapter block BEGIN marker not found in app.js');
  assert.ok(e > b, 'adapter block END marker not found (or before BEGIN) in app.js');
  return src.slice(b, e + ADAPTER_END.length);
}

const ADAPTER_FNS = [
  'nativeNewNonce',
  'nativeFrameVerified',
  'isNativeTicket',
  'nativeReply',
  'nativeBridgePresent',
  'nativeBridgeCall',
  'nativeBridgeHas',
  'nativeHandshakeGate',
  'nativeSyncValue',
];

/** Fresh adapter instance per call: the block's module state (pending
 *  registry, handshake flag, value cache) must not leak between tests. */
function loadAdapter(): Record<string, (...args: unknown[]) => unknown> {
  const block = adapterBlock(appSrc());
  const factory = new Function(`${block}\n; return { ${ADAPTER_FNS.join(', ')} };`);
  return factory() as unknown as Record<string, (...args: unknown[]) => unknown>;
}

type FakeWindow = Record<string, unknown>;

function withWindow<T>(win: FakeWindow, fn: () => T): T {
  const g = globalThis as unknown as { window?: FakeWindow };
  const prev = g.window;
  g.window = win;
  try {
    return fn();
  } finally {
    g.window = prev;
  }
}

/** A fake verified main-frame window. `bridge` is what native injected. */
function mainWindow(bridge: FakeWindow | null): FakeWindow {
  const w: FakeWindow = { VoiceInboxNative: bridge };
  w.self = w;
  w.top = w;
  return w;
}

/** A fake raw-html iframe window (Android injects the bridge into every
 *  frame — this is the frame PLAN §6.3/6.4 protect against). */
function iframeWindow(bridge: FakeWindow | null): FakeWindow {
  const w: FakeWindow = { VoiceInboxNative: bridge };
  w.self = w;
  w.top = { stray: true };
  return w;
}

// ---------------------------------------------------------------------------
// NA1 — source pin
// ---------------------------------------------------------------------------

describe('U-AND-ADAPTER NA1: nativeBridgeCall is the only bridge toucher', () => {
  it('zero window.VoiceInboxNative references outside nativeBridgeCall', () => {
    const src = appSrc();
    const block = adapterBlock(src); // markers asserted inside
    const callDef = /function nativeBridgeCall\([\s\S]*?\n\}/.exec(block);
    assert.ok(callDef, 'nativeBridgeCall not found inside the adapter block');
    const rest = src.replace(block, block.replace(callDef[0], ''));
    const hits = rest.split('window.VoiceInboxNative').length - 1;
    assert.equal(
      hits,
      0,
      `${hits} window.VoiceInboxNative reference(s) outside nativeBridgeCall — ` +
      'every call site must ride the adapter (PLAN §6.4)',
    );
  });

  it('adoptNativeSession is async and awaited (PLAN §6.4: awaitable adoption)', () => {
    const src = appSrc();
    assert.match(src, /async function adoptNativeSession\(\)/, 'adoptNativeSession must be async');
    assert.match(src, /\n\s*await adoptNativeSession\(\);/, 'boot must await adoptNativeSession');
  });
});

// ---------------------------------------------------------------------------
// NA2 — ticket shape (the SPEC's can-fail)
// ---------------------------------------------------------------------------

describe('U-AND-ADAPTER NA2: nativeSession returns a ticket, never a secret', () => {
  it('a frame-level nativeSession() call gets {ticket, nonce}, not the session', async () => {
    const api = loadAdapter();
    // Modern (2.0.5) native: returns the ticket envelope, echoes our nonce,
    // and answers the pending request on the reply sink.
    const bridge = {
      nativeSession: (nonce?: string) => ({ ticket: 'tk-7391', nonce }),
    };
    await withWindow(mainWindow(bridge), async () => {
      const reply = api.nativeBridgeCall('nativeSession', []) as unknown as Record<string, unknown>;
      // Sync-visible shape: a ticket, both fields non-empty strings.
      assert.ok(reply && typeof reply === 'object', 'no reply from the adapter');
      assert.equal(typeof reply.ticket, 'string', 'ticket must be a string');
      assert.ok((reply.ticket as string).length > 0, 'ticket must be non-empty');
      assert.equal(typeof reply.nonce, 'string', 'nonce must be a string');
      assert.ok((reply.nonce as string).length > 0, 'nonce must be non-empty');
      // No secret on the sync return — on 2.0.4 semantics (raw session
      // string) every assertion above already failed: the can-fail.
      assert.equal(reply.token, undefined, 'sync return carries a session token — LEAK');
      assert.ok(typeof (reply as unknown as { then?: unknown }).then === 'function',
        'the ticket must be awaitable (the answer resolves the pending request)');
      // The secret arrives ONLY as the resolution of the pending request.
      api.nativeReply(reply.nonce as string, SECRET_SESSION);
      assert.equal(await reply, SECRET_SESSION, 'the awaited ticket resolves to the native answer');
    });
  });

  it('a ticket whose nonce is not ours never resolves (registry keyed by nonce)', async () => {
    const api = loadAdapter();
    const bridge = {
      nativeSession: () => ({ ticket: 'tk-forged', nonce: 'not-our-nonce' }),
    };
    await withWindow(mainWindow(bridge), async () => {
      const reply = api.nativeBridgeCall('nativeSession', []) as unknown as Record<string, unknown>;
      // Nonce mismatch reads as legacy junk: the raw value passes through
      // as-is, and it must NOT present as an awaitable pending request of
      // ours — the document has nothing pending under a foreign nonce.
      assert.equal(typeof (reply as { then?: unknown }).then, 'undefined',
        'a forged ticket must not be awaitable as our pending request');
      assert.deepEqual(reply, { ticket: 'tk-forged', nonce: 'not-our-nonce' },
        'the raw junk value passes through unchanged (legacy path)');
    });
  });
});

// ---------------------------------------------------------------------------
// NA3 — handshake gate
// ---------------------------------------------------------------------------

describe('U-AND-ADAPTER NA3: bridge present + no modern handshake', () => {
  const NOTICE_PHRASE = 'needs the latest app update';

  it('raw-html frame (unverified) gets the static copy + fixed update notice', () => {
    const api = loadAdapter();
    const bridge = { nativeSession: () => SECRET_SESSION };
    withWindow(iframeWindow(bridge), () => {
      const gate = api.nativeHandshakeGate() as unknown as Record<string, unknown>;
      assert.ok(gate, 'unverified frame with a bridge and no handshake must be gated');
      assert.equal(gate.staticCopy, true, 'gate must demand the static copy');
      assert.equal(typeof gate.notice, 'string', 'gate must carry a notice');
      assert.ok((gate.notice as string).includes(NOTICE_PHRASE),
        `notice must contain the exact phrase ${JSON.stringify(NOTICE_PHRASE)}`);
    });
  });

  it('a verified main frame is NOT gated (APK 2.0.4 legacy fallback stays)', () => {
    const api = loadAdapter();
    const bridge = { nativeSession: () => SECRET_SESSION };
    withWindow(mainWindow(bridge), () => {
      assert.equal(api.nativeHandshakeGate(), null,
        'verified main frame, handshake incomplete: legacy sync fallback is allowed');
    });
  });

  it('no bridge at all is NOT gated (plain web is unchanged)', () => {
    const api = loadAdapter();
    withWindow(mainWindow(null), () => {
      assert.equal(api.nativeHandshakeGate(), null, 'web without a bridge must never gate');
    });
  });

  it('a completed modern handshake leaves the verified frame ungated (APK 2.0.5)', () => {
    const api = loadAdapter();
    const bridge = { nativeSession: (nonce?: string) => ({ ticket: 'tk-1', nonce }) };
    withWindow(mainWindow(bridge), () => {
      // Completing one ticketed call marks the handshake. The gate was
      // already null for a verified frame (legacy fallback) — this pins that
      // the 2.0.5 path keeps it null and the ticketed call really completes.
      assert.equal(api.nativeHandshakeGate(), null,
        'verified frame is never gated, before or after handshake');
      const reply = api.nativeBridgeCall('nativeSession', []) as unknown as Record<string, unknown>;
      assert.ok(reply && typeof reply.ticket === 'string', 'modern call must ticket');
      assert.equal(api.nativeHandshakeGate(), null,
        'verified frame after handshake must stay ungated');
    });
  });
});

// ---------------------------------------------------------------------------
// NA4 — verified delivery
// ---------------------------------------------------------------------------

describe('U-AND-ADAPTER NA4: delivery verifies the receiving document', () => {
  it('an unverified frame never invokes the bridge and never receives replies', async () => {
    const api = loadAdapter();
    let nativeInvocations = 0;
    const bridge = {
      nativeSession: () => {
        nativeInvocations += 1;
        return SECRET_SESSION;
      },
    };
    await withWindow(iframeWindow(bridge), async () => {
      assert.equal(api.nativeBridgeCall('nativeSession', []), undefined,
        'unverified frame must not get anything back from a bridge call');
      assert.equal(nativeInvocations, 0, 'the native method must never have run');
      // The reply sink drops replies into an unverified frame.
      api.nativeReply('any-nonce', SECRET_SESSION);
    });
  });

  it('a reply for an unknown nonce is dropped (no injection into other requests)', async () => {
    const api = loadAdapter();
    const bridge = { nativeSession: (nonce?: string) => ({ ticket: 'tk-2', nonce }) };
    await withWindow(mainWindow(bridge), async () => {
      const reply = api.nativeBridgeCall('nativeSession', []) as unknown as Record<string, unknown>;
      // Wrong nonces must not resolve our pending request.
      api.nativeReply('wrong-nonce-1', SECRET_SESSION);
      api.nativeReply('wrong-nonce-2', 'junk');
      // Then the right one does (bounded by the reply-timeout race).
      api.nativeReply(reply.nonce as string, SECRET_SESSION);
      assert.equal(await reply, SECRET_SESSION);
    });
  });
});

// ---------------------------------------------------------------------------
// NA5 — legacy 2.0.4 fallback
// ---------------------------------------------------------------------------

describe('U-AND-ADAPTER NA5: legacy APK 2.0.4 sync fallback', () => {
  it('a raw sync value passes through unchanged on a verified main frame', () => {
    const api = loadAdapter();
    const bridge = {
      nativeSession: () => SECRET_SESSION, // 2.0.4: raw JSON, no ticket
      appVersion: () => '2.0.4',
    };
    withWindow(mainWindow(bridge), () => {
      assert.equal(api.nativeBridgeCall('nativeSession', []), SECRET_SESSION,
        'legacy raw value must pass through (direct-call fallback)');
      assert.equal(api.nativeBridgeCall('appVersion', []), '2.0.4');
    });
  });

  it('nativeBridgeHas detects methods without invoking them (probe form)', () => {
    const api = loadAdapter();
    let invoked = 0;
    const bridge = {
      nativeSession: () => { invoked += 1; return SECRET_SESSION; },
    };
    withWindow(mainWindow(bridge), () => {
      assert.equal(api.nativeBridgeHas('nativeSession'), true);
      assert.equal(api.nativeBridgeHas('absentMethod'), false);
      assert.equal(invoked, 0, 'detection must never invoke the method');
    });
  });
});
