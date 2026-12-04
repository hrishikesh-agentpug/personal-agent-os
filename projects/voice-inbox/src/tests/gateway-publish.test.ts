/**
 * Descriptor-publish tests (cloud-gateway WP-05, SPEC contract 3): the
 * descriptor shape (exact key set, NO `owner` — DP-5c), the no-enrol-token
 * and empty-allowlist refusals, the 5s/30s/120s retry ladder (fake sleep),
 * no retry on a 4xx, and the exact stdout log lines of
 * `startDescriptorPublish`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PUBLISH_FETCH_TIMEOUT_MS,
  buildDescriptor,
  publishDescriptor,
  startDescriptorPublish,
} from '../gateway-publish.js';
import { validateDescriptor } from '../../relay/gateway-protocol.js';
import { type VoiceInboxConfig } from '../config.js';

const PUBLISHED_AT = '2026-11-20T10:00:00.000Z';

function makeConfig(opts?: {
  publish?: boolean;
  allowlist?: Array<{ email: string; role: 'operator' | 'member' }>;
  relayOrigin?: string | null;
}): VoiceInboxConfig {
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '0_0',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  Object.assign(config, {
    gateway: {
      url: 'https://gw.example',
      instanceId: 'personal-pc',
      label: 'Personal',
      directOrigin: 'https://x.ts.net',
      relayOrigin: opts?.relayOrigin === null ? undefined : (opts?.relayOrigin ?? 'https://relay.example'),
      passKeys: [{ kid: 'k1', kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'A'.repeat(43) }],
      publish: opts?.publish ?? true,
    },
    ssoAllowlist:
      opts?.allowlist ??
      [
        { email: 'user4@example.com', role: 'operator' },
        { email: 'user5@example.com', role: 'member' },
      ],
  });
  return config;
}

const SPEC_DESCRIPTOR = {
  v: 1,
  instance_id: 'personal-pc',
  label: 'Personal',
  direct_origin: 'https://x.ts.net',
  relay_origin: 'https://relay.example',
  grants: [
    { email: 'user4@example.com', role: 'operator' },
    { email: 'user5@example.com', role: 'member' },
  ],
  published_at: PUBLISHED_AT,
};

describe('buildDescriptor (contract 3 shape)', () => {
  it('PUB-1: equals the SPEC example exactly — no owner key', () => {
    const built = buildDescriptor(makeConfig(), PUBLISHED_AT);
    assert.ok(built.ok, `expected ok, got ${JSON.stringify(built)}`);
    assert.deepEqual(built.descriptor, SPEC_DESCRIPTOR);
    assert.equal('owner' in built.descriptor, false, 'the descriptor must never carry owner (DP-5c)');
    assert.equal(validateDescriptor(built.descriptor), 'ok');
  });

  it('PUB-2: a leftover owner line on the gateway config publishes the SAME descriptor', () => {
    const config = makeConfig();
    // DP-5(c): a stale `voice_inbox.gateway.owner:` line parses as an
    // unknown key — inert. Simulate the parsed result: the property exists
    // on the object but the builder must never read it.
    const gw = config.gateway as unknown as Record<string, unknown>;
    gw['owner'] = 'exampleterm11@example.com';
    const built = buildDescriptor(config, PUBLISHED_AT);
    assert.ok(built.ok);
    assert.deepEqual(built.descriptor, SPEC_DESCRIPTOR);
    assert.equal('owner' in built.descriptor, false);
    assert.equal(validateDescriptor(built.descriptor), 'ok');
  });

  it('PUB-3: relay_origin null when absent', () => {
    const built = buildDescriptor(makeConfig({ relayOrigin: null }), PUBLISHED_AT);
    assert.ok(built.ok);
    assert.equal((built.descriptor as Record<string, unknown>)['relay_origin'], null);
    assert.equal(validateDescriptor(built.descriptor), 'ok');
  });

  it('PUB-4: an empty sso.allowlist fails as invalid-descriptor:grants', () => {
    const built = buildDescriptor(makeConfig({ allowlist: [] }), PUBLISHED_AT);
    assert.deepEqual(built, { ok: false, reason: 'invalid-descriptor:grants' });
  });
});

describe('publishDescriptor', () => {
  const OK_BODY = JSON.stringify({ ok: true });

  function makeDeps(responder: () => Promise<Response>) {
    const sleeps: number[] = [];
    const calls: Array<{ url: string; init: RequestInit }> = [];
    return {
      sleeps,
      calls,
      deps: {
        fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ url: String(input), init: init ?? {} });
          return responder();
        }) as typeof fetch,
        readSecret: (key: string) => (key === 'PA_GATEWAY_ENROL_TOKEN' ? 'enrol-token' : undefined),
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
        nowIso: () => PUBLISHED_AT,
      },
    };
  }

  it('PUB-5: no enrol token ⇒ no-enrol-token, no fetch', async () => {
    const { calls, deps } = makeDeps(async () => new Response(OK_BODY, { status: 200 }));
    const result = await publishDescriptor(makeConfig(), {
      ...deps,
      readSecret: () => undefined,
    });
    assert.equal(result, 'no-enrol-token');
    assert.equal(calls.length, 0, 'a missing enrol token must fetch nothing');
  });

  it('PUB-6: success posts the descriptor to the gateway with the enrol bearer', async () => {
    const { calls, sleeps, deps } = makeDeps(async () => new Response(OK_BODY, { status: 200 }));
    const result = await publishDescriptor(makeConfig(), deps);
    assert.equal(result, 'published');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://gw.example/api/instances/personal-pc/descriptor');
    assert.equal(calls[0].init.method, 'POST');
    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers['authorization'], 'Bearer enrol-token');
    assert.equal(headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), SPEC_DESCRIPTOR);
    assert.deepEqual(sleeps, [], 'a success must not retry');
    // RECHECK-1 (WP-05 verify finding 2): every attempt carries an abort
    // signal — a wedged gateway socket must fail the attempt at the publish
    // fetch timeout, never hang the fire-and-forget ladder on undici's
    // 300 s default. Same seam as the pass door's 5 s JWKS fetch.
    assert.ok(calls[0].init.signal instanceof AbortSignal, 'the publish fetch must carry an abort signal');
    assert.equal(PUBLISH_FETCH_TIMEOUT_MS, 5000, 'the publish fetch timeout matches the JWKS fetch precedent');
  });

  it('PUB-7: 5xx retries the exact ladder [5000, 30000, 120000] then reports http-<status>', async () => {
    const { calls, sleeps, deps } = makeDeps(async () => new Response('boom', { status: 500 }));
    const result = await publishDescriptor(makeConfig(), deps);
    assert.equal(result, 'http-500');
    assert.deepEqual(sleeps, [5_000, 30_000, 120_000]);
    assert.equal(calls.length, 4, '1 initial + 3 retries');
  });

  it('PUB-8: a network error retried through the ladder then reports network', async () => {
    const { sleeps, deps } = makeDeps(async () => {
      throw new Error('dns fail');
    });
    const result = await publishDescriptor(makeConfig(), deps);
    assert.equal(result, 'network');
    assert.deepEqual(sleeps, [5_000, 30_000, 120_000]);
  });

  it('PUB-9: a 4xx never retries', async () => {
    const { calls, sleeps, deps } = makeDeps(async () => new Response('unauthorized', { status: 401 }));
    const result = await publishDescriptor(makeConfig(), deps);
    assert.equal(result, 'http-401');
    assert.deepEqual(sleeps, [], 'a 4xx must not retry');
    assert.equal(calls.length, 1);
  });
});

describe('startDescriptorPublish (production wiring + log lines)', () => {
  function captureLog(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(' '));
    };
    return { lines, restore: () => (console.log = orig) };
  }

  it('PUB-10: no enrol token logs exactly the not-published line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-gw-pub-'));
    const savedPaHome = process.env.PA_HOME;
    process.env.PA_HOME = dir;
    writeFileSync(join(dir, 'secrets.env'), 'OTHER=x\n', 'utf8');
    const captured = captureLog();
    try {
      startDescriptorPublish(makeConfig({ publish: true }));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(captured.lines, ['voice-inbox: gateway descriptor not published (no-enrol-token)']);
    } finally {
      captured.restore();
      if (savedPaHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = savedPaHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PUB-11: publish:false logs NOTHING; gateway absent logs NOTHING', async () => {
    const captured = captureLog();
    try {
      startDescriptorPublish(makeConfig({ publish: false }));
      startDescriptorPublish({ ...makeConfig(), gateway: undefined });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(captured.lines, []);
    } finally {
      captured.restore();
    }
  });

  it('PUB-12: a success logs exactly the published line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-gw-pub-'));
    const savedPaHome = process.env.PA_HOME;
    process.env.PA_HOME = dir;
    writeFileSync(join(dir, 'secrets.env'), 'PA_GATEWAY_ENROL_TOKEN=t\n', 'utf8');
    const captured = captureLog();
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
      startDescriptorPublish(makeConfig({ publish: true }));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(captured.lines, ['voice-inbox: gateway descriptor published (personal-pc)']);
    } finally {
      captured.restore();
      globalThis.fetch = origFetch;
      if (savedPaHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = savedPaHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
