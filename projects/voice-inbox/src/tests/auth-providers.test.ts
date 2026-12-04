/**
 * Auth provider registry tests (AI-220 auth broker Phase A, WP-B): registry
 * completeness against `OAUTH_PROVIDERS` and the four-placeholder argv
 * substitution rule (§3.4).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OAUTH_PROVIDERS } from '../contracts.js';
import {
  AUTH_PROVIDER_CONFIGS,
  getProviderConfig,
  isScriptHttpProvider,
  renderArgv,
} from '../auth-providers.js';

describe('auth provider registry — completeness and argv rendering', () => {
  it('registers exactly the OAUTH_PROVIDERS list, each keyed by its own name', () => {
    assert.deepEqual(Object.keys(AUTH_PROVIDER_CONFIGS), [...OAUTH_PROVIDERS]);
    for (const key of Object.keys(AUTH_PROVIDER_CONFIGS)) {
      assert.equal(AUTH_PROVIDER_CONFIGS[key].name, key);
    }
  });

  it('getProviderConfig looks up a registered provider and misses an unknown one', () => {
    assert.equal(getProviderConfig('google')?.name, 'google');
    assert.equal(getProviderConfig('microsoft'), undefined);
  });

  it('codex is registered as a device-display config — no exchange, no token_file', () => {
    const codex = getProviderConfig('codex');
    assert.ok(codex, 'codex must be registered');
    assert.deepEqual(codex.authorize, { kind: 'device-display' });
    assert.equal(codex.exchange, undefined);
    assert.equal(codex.token_file, undefined);
    assert.equal(isScriptHttpProvider(codex), false);
  });

  it('google keeps the script authorize + script exchange shape with a token_file', () => {
    const google = getProviderConfig('google');
    assert.ok(google, 'google must be registered');
    assert.ok(isScriptHttpProvider(google), 'google must be a script/http config');
    assert.equal(google.authorize.kind, 'script');
    assert.equal(google.exchange.kind, 'script');
    assert.equal(typeof google.token_file, 'string');
  });

  it('renderArgv substitutes the four placeholders', () => {
    const argv = renderArgv(['--no-send', '--chat-id', '{chat_id}', '--redirect-uri', '{redirect_uri}'], {
      chat_id: '-1001234567890',
      redirect_uri: 'https://example.test/bridge',
    });
    assert.deepEqual(argv, [
      '--no-send',
      '--chat-id',
      '-1001234567890',
      '--redirect-uri',
      'https://example.test/bridge',
    ]);
    assert.deepEqual(
      renderArgv(['--code', '{code}', '--state', '{state}'], { code: 'abc123', state: 'deadbeef' }),
      ['--code', 'abc123', '--state', 'deadbeef']
    );
  });

  it('renderArgv throws on any other placeholder', () => {
    assert.throws(
      () => renderArgv(['--x', '{nope}'], {}),
      /^Error: unknown placeholder in provider argv: \{nope\}$/
    );
  });
});
