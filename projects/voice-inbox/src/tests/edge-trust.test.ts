/**
 * edge-trust unit tests (cloud-gateway WP-02, SPEC contract 1.3): the ONE
 * reader's parsing table. The header name is asserted as the protocol.js
 * export by IDENTITY, never a literal.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { edgeFactsOf, RELAY_ORIGIN_HEADER } from '../edge-trust.js';
import { RELAY_ORIGIN_HEADER as PROTOCOL_HEADER } from '../../relay/protocol.js';

describe('edgeFactsOf', () => {
  it('no stamp ⇒ direct, authority = the Host header trimmed + lowercased', () => {
    assert.deepEqual(edgeFactsOf({ host: '127.0.0.1:8787' }), {
      via: 'direct',
      authority: '127.0.0.1:8787',
    });
    assert.deepEqual(edgeFactsOf({ host: '  Desktop.Example:443 ' }), {
      via: 'direct',
      authority: 'desktop.example:443',
    });
  });

  it('an http(s) stamp ⇒ relay, authority = its lowercased host[:port]', () => {
    assert.deepEqual(edgeFactsOf({ host: '127.0.0.1:8787', [RELAY_ORIGIN_HEADER]: 'https://Relay.Example:8443/' }), {
      via: 'relay',
      authority: 'relay.example:8443',
    });
    assert.deepEqual(edgeFactsOf({ host: '127.0.0.1:8787', [RELAY_ORIGIN_HEADER]: 'http://relay.example' }), {
      via: 'relay',
      authority: 'relay.example',
    });
  });

  it('an unparseable stamp ⇒ relay with empty authority', () => {
    assert.deepEqual(edgeFactsOf({ host: '127.0.0.1:8787', [RELAY_ORIGIN_HEADER]: 'garbage' }), {
      via: 'relay',
      authority: '',
    });
  });

  it('a non-http(s) stamp ⇒ relay with empty authority', () => {
    assert.deepEqual(edgeFactsOf({ host: '127.0.0.1:8787', [RELAY_ORIGIN_HEADER]: 'ftp://x' }), {
      via: 'relay',
      authority: '',
    });
  });

  it('an empty-string stamp ⇒ direct (absent)', () => {
    assert.deepEqual(edgeFactsOf({ host: '127.0.0.1:8787', [RELAY_ORIGIN_HEADER]: '' }), {
      via: 'direct',
      authority: '127.0.0.1:8787',
    });
  });

  it('an array-valued stamp takes element 0', () => {
    assert.deepEqual(
      edgeFactsOf({
        host: '127.0.0.1:8787',
        [RELAY_ORIGIN_HEADER]: ['https://relay.example', 'https://other.example'],
      }),
      { via: 'relay', authority: 'relay.example' }
    );
  });

  it('a missing Host header ⇒ empty authority (direct)', () => {
    assert.deepEqual(edgeFactsOf({}), { via: 'direct', authority: '' });
    assert.deepEqual(edgeFactsOf({ [RELAY_ORIGIN_HEADER]: '' }), { via: 'direct', authority: '' });
  });

  it('the re-exported header name IS the protocol.js export (identity, not a literal)', () => {
    assert.strictEqual(RELAY_ORIGIN_HEADER, PROTOCOL_HEADER);
    assert.strictEqual(typeof RELAY_ORIGIN_HEADER, 'string');
    assert.ok(RELAY_ORIGIN_HEADER.length > 0);
  });
});
