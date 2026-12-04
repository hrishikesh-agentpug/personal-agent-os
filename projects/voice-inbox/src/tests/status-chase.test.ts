import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { STATUS_CHASE_PHRASES, isStatusChaseText } from '../status-chase.js';

describe('status-chase: exact-match chase-up detector (WP-3, 2026-10-15)', () => {
  it('matches every pinned phrase', () => {
    for (const phrase of STATUS_CHASE_PHRASES) {
      assert.equal(isStatusChaseText(phrase), true, `pinned phrase must match: ${phrase}`);
    }
  });

  it('normalizes case, punctuation and whitespace (both sides)', () => {
    const cases: Array<[string, string]> = [
      ['Status', 'status'],
      ['STATUS!!!', 'status'],
      ['  any   updates? ', 'any updates'],
      ["what's happening?", 'whats happening (the apostrophe entry stays honest — both sides normalize)'],
      ["HOW'S IT GOING", 'hows it going (normalize-both-sides: raw-list compare would miss this)'],
      ['where are we on this...', 'where are we on this'],
    ];
    for (const [raw, why] of cases) {
      assert.equal(isStatusChaseText(raw), true, `${raw} must match (${why})`);
    }
  });

  it('never substring-matches: near-misses must NOT match', () => {
    const nearMisses = [
      'update my calendar',
      'what happened to my calendar',
      'what is the status of my refund',
      'hello there',
      'still waiting for the file',
      'status report for the team meeting',
    ];
    for (const text of nearMisses) {
      assert.equal(isStatusChaseText(text), false, `${text} must NOT match`);
    }
  });

  it('empty, whitespace-only and absent text never match', () => {
    assert.equal(isStatusChaseText(''), false);
    assert.equal(isStatusChaseText('   '), false);
    assert.equal(isStatusChaseText(null), false);
    assert.equal(isStatusChaseText(undefined), false);
  });
});
