import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { capReason, matchKeywordPin, TYPED_ROUTING_REASON_MAX_CHARS } from '../src/lib/voice-inbox-typed-routing.js';

// Unified routing brain phase E: the typed TypeSafe judgment is retired; the
// module keeps the keyword pin and the reason cap the placement action uses.

describe('voice-inbox placement helpers', () => {
  it('matchKeywordPin returns the first keyword contained in the request', () => {
    const table = { invoice: '-1_5', bill: '-1_6' };
    assert.deepEqual(matchKeywordPin('Pay the BILL and the invoice', table), { keyword: 'invoice', topicKey: '-1_5' });
    assert.equal(matchKeywordPin('nothing', table), undefined);
  });

  it('capReason keeps a reason of up to 300 chars and caps a longer one with an ellipsis', () => {
    assert.equal(capReason('short'), 'short');
    assert.equal(capReason('m'.repeat(300)), 'm'.repeat(300));
    const long = capReason('n'.repeat(400));
    assert.equal(long.length, TYPED_ROUTING_REASON_MAX_CHARS);
    assert.ok(long.endsWith('…'));
  });
});
