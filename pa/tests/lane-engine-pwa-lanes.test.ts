import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { laneTurnTitle } from '../src/lib/lane-engine/pwa-lanes.js';

// Unified routing brain phase D, WP-D11 (spec §4.14). The pwa lane thread
// record helper: the title a lane turn's record carries.

describe('pwa lane thread-record helpers (phase D WP-D11)', () => {
  it('PL1: laneTurnTitle — the T5 title, and the bare T17 title with no q_id', () => {
    assert.equal(laneTurnTitle('rq-a'), 'Lane turn rq-a');
    assert.equal(laneTurnTitle(undefined), 'Lane turn');
    // the 80-char cap
    assert.equal(laneTurnTitle(`rq-${'x'.repeat(120)}`).length, 80);
    assert.equal(laneTurnTitle('rq-a'), laneTurnTitle('rq-a').slice(0, 80));
  });
});
