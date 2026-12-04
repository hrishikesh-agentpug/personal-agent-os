import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mintConversation } from '../src/lib/conversation-mint.js';
import { resolveMintPolicy, setMintPolicyConfigLoader } from '../src/lib/channels.js';
import { DEFAULT_MINT_POLICY, type MintPolicy } from '../src/lib/topic-registry.js';

describe('resolveMintPolicy (channels.ts seam)', () => {
  afterEach(() => {
    setMintPolicyConfigLoader(undefined);
  });

  it('DEFAULT_MINT_POLICY is the fixed literal', () => {
    assert.equal<MintPolicy>(DEFAULT_MINT_POLICY, 'fixed');
  });

  it('an explicit block wins: open passes through, absent/invalid falls to fixed', async () => {
    assert.equal(await resolveMintPolicy({ mint_policy: 'open' }), 'open');
    assert.equal(await resolveMintPolicy({ mint_policy: 'fixed' }), 'fixed');
    assert.equal(await resolveMintPolicy({}), 'fixed');
    assert.equal(await resolveMintPolicy(undefined), 'fixed');
    assert.equal(await resolveMintPolicy(null), 'fixed');
  });

  it('an explicit block skips the loader entirely (no config read)', async () => {
    setMintPolicyConfigLoader(() => {
      throw new Error('loader must not be called when a block is passed');
    });
    assert.equal(await resolveMintPolicy({ mint_policy: 'fixed' }), 'fixed');
  });

  it('reads the injected loader: open honored, absent field ⇒ fixed', async () => {
    setMintPolicyConfigLoader(async () => ({ topics: { mint_policy: 'open' } }));
    assert.equal(await resolveMintPolicy(), 'open');
    setMintPolicyConfigLoader(async () => ({ topics: {} }));
    assert.equal(await resolveMintPolicy(), 'fixed');
    setMintPolicyConfigLoader(async () => undefined);
    assert.equal(await resolveMintPolicy(), 'fixed');
  });

  it('a throwing loader (missing/corrupt config.yaml) fails safe to fixed', async () => {
    setMintPolicyConfigLoader(async () => {
      throw new Error('Config not found');
    });
    assert.equal(await resolveMintPolicy(), 'fixed');
  });
});

describe('mintConversation policy gate (class × policy matrix, phase 4 §4.3)', () => {
  let home: string;
  let seam: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pa-mintpolicy-'));
    process.env.PA_HOME = home;
    seam = join(home, 'registry.json');
  });

  afterEach(() => {
    setMintPolicyConfigLoader(undefined);
    rmSync(home, { recursive: true, force: true });
  });

  it('fixed + runtime (default) REFUSES — the exact refusal string', async () => {
    // No config.yaml in the temp PA_HOME: the real loader throws ⇒ 'fixed'.
    await assert.rejects(
      () => mintConversation({ name: 'X', channel: 'pwa', registryPath: seam }),
      (err: unknown) => {
        const msg = (err as Error).message;
        assert.match(
          msg,
          /^mint refused: topics\.mint_policy is 'fixed' — runtime callers file into the bucket and record an area proposal$/,
        );
        return true;
      },
    );
  });

  it('the refusal fires BEFORE any lock section — no registry file is created', async () => {
    await assert.rejects(
      () => mintConversation({ name: 'X', channel: 'pwa', registryPath: seam }),
      /mint refused:/,
    );
    assert.equal(existsSync(seam), false, 'registry never created by a refused mint');
    assert.equal(existsSync(`${seam}.lock`), false, 'no lock dir ever created by a refused mint');
  });

  it('fixed + user passes', async () => {
    const r = await mintConversation({ name: 'Lane', channel: 'pwa', registryPath: seam, mintClass: 'user' });
    assert.equal(r.status, 'minted');
    assert.equal(r.key, '0_0');
  });

  it('fixed + system passes', async () => {
    const r = await mintConversation({ name: 'Lane', channel: 'pwa', registryPath: seam, mintClass: 'system' });
    assert.equal(r.status, 'minted');
  });

  it('open + runtime (default) passes — behavior byte-identical to the pre-gate spine', async () => {
    setMintPolicyConfigLoader(async () => ({ topics: { mint_policy: 'open' } }));
    const r = await mintConversation({ name: 'Lane', channel: 'pwa', registryPath: seam });
    assert.equal(r.status, 'minted');
  });

  it('fixed explicitly configured + runtime still refuses', async () => {
    setMintPolicyConfigLoader(async () => ({ topics: { mint_policy: 'fixed' } }));
    await assert.rejects(
      () => mintConversation({ name: 'X', channel: 'pwa', registryPath: seam }),
      /mint refused:/,
    );
  });

  it('a telegram lane request refuses at the gate — no transport exists to consult any more (WP-12)', async () => {
    await assert.rejects(
      () => mintConversation({ name: 'X', channel: 'telegram', registryPath: seam }),
      /mint refused:|cannot mint/,
    );
  });
});
