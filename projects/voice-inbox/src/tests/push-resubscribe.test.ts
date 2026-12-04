/**
 * WP-T2 (request-status wave, 2026-11-10) — push re-registration.
 *
 * Pin: EVERY `subscribeWebPush()` call re-posts the browser's Web Push
 * subscription to `/push/subscribe`, and `pushSubscribed` turns true ONLY
 * after that POST succeeds. The server store upserts by endpoint
 * (`src/web-push-store.ts`), so re-posting an existing browser subscription
 * is idempotent and re-teaches a server that dropped the endpoint (a
 * 404/410 prune).
 *
 * Pre-change behaviour (the red this suite proves): a live browser
 * subscription short-circuited the function (`pushSubscribed = true;
 * return`), so the endpoint was never re-posted — and `pushSubscribed`
 * stayed true even while the server held no subscription, suppressing the
 * in-app notification fallback.
 *
 * REAL functions sliced from public/app.js and run in a sandbox (the
 * vi-play-stop.test.ts idiom: execute the REAL source, never a hand copy).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

/** sliceFn + the async walk-back (harness rule — see steer-queue-ui.test.ts). */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

const SLICES =
  sliceFn(APP_SRC, 'urlBase64ToUint8Array') + '\n' +
  sliceFn(APP_SRC, 'subscribeWebPush');

interface ApiCall { path: string; init: any }
interface FakeSubscription { toJSON(): { endpoint: string; keys: { p256dh: string; auth: string } } }

const EXISTING_SUB: FakeSubscription = {
  toJSON: () => ({ endpoint: 'https://push.example/e1', keys: { p256dh: 'k1', auth: 'a1' } }),
};
const NEW_SUB: FakeSubscription = {
  toJSON: () => ({ endpoint: 'https://push.example/e2', keys: { p256dh: 'k2', auth: 'a2' } }),
};

function makePushSandbox(opts: { existingSub: FakeSubscription | null; failPost?: boolean }) {
  const apiCalls: ApiCall[] = [];
  const subscribeCalls: any[] = [];
  const api = async (path: string, init?: any): Promise<any> => {
    apiCalls.push({ path, init });
    if (path === '/push/subscribe' && opts.failPost) throw new Error('offline');
    if (path === '/push/vapid-public-key') return { publicKey: 'AAAA' };
    return { ok: true };
  };
  const pushManager = {
    getSubscription: async () => opts.existingSub,
    subscribe: async (init: any) => { subscribeCalls.push(init); return NEW_SUB; },
  };
  const navigator: any = {
    serviceWorker: { ready: Promise.resolve({ pushManager }) },
    userAgent: 'test-agent',
  };
  const window: any = { PushManager: function PushManager() {} };
  const consoleStub: any = { warn: (..._args: unknown[]) => {} };
  const factory = new Function(
    'navigator', 'window', 'api', 'console',
    'let pushSubscribed = false;\n' + SLICES +
    '\nreturn { subscribeWebPush, isSubscribed: () => pushSubscribed };',
  );
  const box = factory(navigator, window, api, consoleStub) as {
    subscribeWebPush: () => Promise<void>;
    isSubscribed: () => boolean;
  };
  const posts = () => apiCalls.filter((c) => c.init && c.init.method === 'POST');
  const gets = () => apiCalls.filter((c) => !c.init || !c.init.method || c.init.method === 'GET');
  return { ...box, apiCalls, posts, gets, subscribeCalls };
}

describe('push-resubscribe (WP-T2) — every subscribeWebPush call re-posts; pushSubscribed waits for the ack', () => {
  it('P1: existing subscription + POST succeeds -> exactly one POST carrying the existing endpoint, no subscribe() call, subscribed true', async () => {
    const sb = makePushSandbox({ existingSub: EXISTING_SUB });
    await sb.subscribeWebPush();
    assert.equal(sb.posts().length, 1, 'the existing subscription is re-posted (not short-circuited)');
    assert.equal(sb.posts()[0].path, '/push/subscribe');
    const body = JSON.parse(String(sb.posts()[0].init.body));
    assert.equal(body.subscription.endpoint, 'https://push.example/e1', 'POST body carries the live subscription');
    assert.equal(body.userAgent, 'test-agent');
    assert.equal(sb.subscribeCalls.length, 0, 'no new subscribe() call for an existing subscription');
    assert.equal(sb.isSubscribed(), true);
  });

  it('P2: existing subscription + POST fails -> isSubscribed() stays false', async () => {
    const sb = makePushSandbox({ existingSub: EXISTING_SUB, failPost: true });
    await sb.subscribeWebPush();
    assert.equal(sb.posts().length, 1, 'the POST is still attempted');
    assert.equal(sb.isSubscribed(), false, 'pushSubscribed must NOT be true while the server holds no acknowledged subscription');
  });

  it('P3: no subscription + POST succeeds -> one GET vapid key, one subscribe(), one POST carrying the new endpoint, subscribed true', async () => {
    const sb = makePushSandbox({ existingSub: null });
    await sb.subscribeWebPush();
    assert.equal(sb.gets().length, 1);
    assert.equal(sb.gets()[0].path, '/push/vapid-public-key');
    assert.equal(sb.subscribeCalls.length, 1, 'browser subscribe() runs when there is no subscription');
    assert.equal(sb.subscribeCalls[0].userVisibleOnly, true);
    assert.ok(sb.subscribeCalls[0].applicationServerKey instanceof Uint8Array, 'VAPID key converted');
    assert.equal(sb.posts().length, 1);
    const body = JSON.parse(String(sb.posts()[0].init.body));
    assert.equal(body.subscription.endpoint, 'https://push.example/e2', 'POST body carries the NEW subscription');
    assert.equal(sb.isSubscribed(), true);
  });

  it('P4: no subscription + POST fails -> isSubscribed() stays false', async () => {
    const sb = makePushSandbox({ existingSub: null, failPost: true });
    await sb.subscribeWebPush();
    assert.equal(sb.subscribeCalls.length, 1, 'browser subscribe() still ran');
    assert.equal(sb.posts().length, 1, 'the POST is still attempted');
    assert.equal(sb.isSubscribed(), false, 'pushSubscribed must NOT be true after a failed subscribe POST');
  });
});
