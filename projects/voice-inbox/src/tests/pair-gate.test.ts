/**
 * POST /api/v1/pair behind the relay poller / tailscale serve: both re-issue
 * internet requests from a loopback socket with a loopback Host, so the
 * loopback gates alone cannot protect the mint. The gate closes whenever
 * Google SSO is configured (non-empty ssoAllowlist).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import { openLedger } from '../ledger.js';
import { pairGateOpen } from '../pair-gate.js';
import type { VoiceInboxConfig } from '../config.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-pair-gate';

const SSO = [{ email: 'op@example.com', role: 'operator' as const }];

function baseConfig(over: Partial<VoiceInboxConfig> = {}): VoiceInboxConfig {
  return {
    port: 8787,
    inboxTopic: '0_0',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
    ...over,
  };
}

// Exactly what the relay poller produces: loopback socket + loopback Host.
function relayReq(): ApiRequest {
  return {
    method: 'POST',
    pathname: '/api/v1/pair',
    query: new URLSearchParams(),
    headers: { host: '127.0.0.1:8787' },
    body: Buffer.alloc(0),
    remoteAddress: '127.0.0.1',
  };
}

async function run(
  config: VoiceInboxConfig,
  gate: (c: VoiceInboxConfig) => boolean | Promise<boolean>,
): Promise<{ status: number; body: unknown; mints: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'vi-pair-gate-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  let mints = 0;
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    pushStorageDir: join(dir, 'push-storage'),
    pairGateFn: async () => gate(config),
    mintPairFn: () => {
      mints += 1;
      return { code: 'ABCDE234', expires_at: '2026-09-28T00:00:00.000Z' };
    },
  };
  try {
    const res = await createRouter(deps)(relayReq());
    return { status: res.status, body: res.body, mints };
  } finally {
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

describe('pairGateOpen', () => {
  it('is false with a non-empty SSO allowlist, true when absent or empty', () => {
    assert.equal(pairGateOpen(baseConfig({ ssoAllowlist: SSO })), false);
    assert.equal(pairGateOpen(baseConfig()), true);
    assert.equal(pairGateOpen(baseConfig({ ssoAllowlist: [] })), true);
  });
});

describe('POST /api/v1/pair from a relay-shaped request', () => {
  it('SSO configured => 404 cloak, nothing minted', async () => {
    const r = await run(baseConfig({ ssoAllowlist: SSO }), pairGateOpen);
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, { ok: false, error: 'not found' });
    assert.equal(r.mints, 0);
  });

  it('CAN FAIL: the old constant-true wiring mints behind SSO (proof the test discriminates)', async () => {
    const r = await run(baseConfig({ ssoAllowlist: SSO }), () => true);
    assert.equal(r.status, 200);
    assert.equal(r.mints, 1);
  });

  it('no SSO configured => still mints (fresh-install onboarding preserved)', async () => {
    const r = await run(baseConfig(), pairGateOpen);
    assert.equal(r.status, 200);
    assert.equal(r.mints, 1);
  });
});

/** Violations of the production wiring contract in server.ts source. */
function wiringViolations(src: string): string[] {
  const out: string[] = [];
  if (!/import \{ pairGateOpen \} from '\.\/pair-gate\.js';/.test(src)) out.push('pairGateOpen import');
  const props = [...src.matchAll(/^\s*pairGateFn:\s*(.+?),?\s*$/gm)].map((m) => m[1]);
  if (props.length !== 1 || props[0] !== 'async () => pairGateOpen(config)') out.push(`pairGateFn wiring: ${props.join(' | ')}`);
  return out;
}

describe('pair gate production wiring (source pin)', () => {
  it('server.ts wires pairGateFn to pairGateOpen(config) and imports it from ./pair-gate.js', () => {
    const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..'); // projects/voice-inbox
    const src = readFileSync(join(pkgRoot, 'src', 'server.ts'), 'utf8');
    assert.deepEqual(wiringViolations(src), []);
  });

  it('CAN FAIL: the constant-true wiring is reported', () => {
    const bad = "import { pairGateOpen } from './pair-gate.js';\n    pairGateFn: async () => true,\n";
    assert.deepEqual(wiringViolations(bad), ['pairGateFn wiring: async () => true']);
  });
});
