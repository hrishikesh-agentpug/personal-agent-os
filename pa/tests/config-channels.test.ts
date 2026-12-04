import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseChannels, parseTopics } from '../src/config.js';
import { resolveChannels, resolveMintChannel, resolveMintPolicy, DEFAULT_CHANNELS } from '../src/lib/channels.js';

describe('parseChannels', () => {
  it('absent block ⇒ undefined', () => {
    assert.equal(parseChannels(undefined), undefined);
    assert.equal(parseChannels(null), undefined);
  });

  it('a full block parses every field', () => {
    assert.deepEqual(
      parseChannels({
        default_mint_channel: 'pwa',
        telegram: { enabled: true, control: false, default_conversation: '-100_0' },
        pwa: { enabled: false, default_conversation: '0_0' },
      }),
      {
        default_mint_channel: 'pwa',
        telegram: { enabled: true, control: false, default_conversation: '-100_0' },
        pwa: { enabled: false, default_conversation: '0_0' },
      },
    );
  });

  it('non-boolean enabled drops the field', () => {
    const out = parseChannels({ telegram: { enabled: 'yes' }, pwa: { enabled: 0 } });
    // both lanes parse to no valid fields ⇒ whole block drops
    assert.equal(out, undefined);
  });

  it('invalid default_mint_channel drops the field', () => {
    const out = parseChannels({ default_mint_channel: 'matrix', telegram: { enabled: false } });
    assert.deepEqual(out, { telegram: { enabled: false } });
  });

  it('empty block ⇒ undefined (drop-empty doctrine)', () => {
    assert.equal(parseChannels({}), undefined);
    assert.equal(parseChannels({ telegram: {} }), undefined);
    assert.equal(parseChannels('bogus'), undefined);
    assert.equal(parseChannels([1, 2]), undefined);
  });

  it('default_conversation grammar: -?\\d+_\\d+ or drop', () => {
    const out = parseChannels({ telegram: { enabled: true, default_conversation: '-100_0' } });
    assert.deepEqual(out, { telegram: { enabled: true, default_conversation: '-100_0' } });
    const bad = parseChannels({ pwa: { default_conversation: 'abc' } });
    assert.equal(bad, undefined);
  });
});

describe('resolveChannels — pwa-only posture (WP-06, SPEC § 2.3)', () => {
  it('DEFAULT_CHANNELS is the EXACT SPEC literal (pwa-on, mint pwa)', () => {
    assert.deepEqual(DEFAULT_CHANNELS, {
      default_mint_channel: 'pwa',
      pwa: { enabled: true },
    });
  });

  it('absent block ⇒ the pwa-only default (WP-12: the legacy telegram row is DELETED)', () => {
    assert.deepEqual(resolveChannels(undefined), {
      default_mint_channel: 'pwa',
      pwa: { enabled: true },
    });
  });

  it('a garbage configured default normalizes to the pwa default', () => {
    assert.equal(resolveChannels({ default_mint_channel: 'matrix' as unknown as 'pwa' }).default_mint_channel, 'pwa');
  });

  it('no legacy telegram row survives on the resolved shape (WP-12-DELETE executed)', () => {
    // An explicit telegram block in raw config parses (tolerant parser) but
    // resolveChannels no longer mirrors it — the row type lost the field and
    // no tombstoned consumer reads it any more.
    assert.equal('telegram' in resolveChannels(undefined), false);
    assert.equal('telegram' in resolveChannels({ telegram: { enabled: false, control: true } } as never), false);
  });
});

describe('lib/CLI mint-gate agreement (pwa-only — WP-06/WP-09 unified edges)', () => {
  it('parseChannels output feeds resolveMintChannel identically to the CLI seam', () => {
    // resolveMintChannel takes the RAW parsed block (literal-false doctrine
    // on pwa.enabled). Post-excision edges: default telegram refuses, absent
    // default resolves pwa.
    const block = parseChannels({ default_mint_channel: 'pwa' });
    assert.equal(resolveMintChannel(undefined, block), 'pwa');
    assert.equal(resolveMintChannel('pwa', parseChannels({ pwa: {} })), 'pwa');
    assert.equal(resolveMintChannel('pwa', parseChannels({ pwa: { enabled: false } })), null);
    assert.equal(resolveMintChannel(undefined, parseChannels(undefined)), 'pwa');
  });
});

describe('resolveMintPolicy (channels.ts, phase 4 §4.3 — block-arg contract)', () => {
  it('an explicit topics block wins over the loader; anything but open is fixed', async () => {
    assert.equal(await resolveMintPolicy({ mint_policy: 'open' }), 'open');
    assert.equal(await resolveMintPolicy({ mint_policy: 'fixed' }), 'fixed');
    assert.equal(await resolveMintPolicy({}), 'fixed');
  });

  it('parseTopics output feeds resolveMintPolicy — an invalid mint_policy defaults to fixed', async () => {
    // parseTopics drops an invalid mint_policy field (warn-and-skip), so the
    // block resolveMintPolicy sees never carries a third value — the pin is
    // that the PAIRED parsers compose to the safe default.
    assert.equal(await resolveMintPolicy(parseTopics({ mint_policy: 'auto' })), 'fixed');
    assert.equal(await resolveMintPolicy(parseTopics({ mint_policy: 'open' })), 'open');
  });
});
