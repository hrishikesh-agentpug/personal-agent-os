import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { parseTopics, loadConfig } from '../src/config.js';

describe('parseTopics', () => {
  it('absent block ⇒ undefined', () => {
    assert.equal(parseTopics(undefined), undefined);
    assert.equal(parseTopics(null), undefined);
  });

  it('a non-mapping block is dropped', () => {
    assert.equal(parseTopics('bogus'), undefined);
    assert.equal(parseTopics([1, 2]), undefined);
  });

  it('a full block parses every field', () => {
    assert.deepEqual(
      parseTopics({
        mint_policy: 'open',
        hidden_areas: ['pets', '!health'],
        consolidation: {
          add_min_conversations: 7,
          add_window_days: 21,
          split_min_conversations: 4,
          split_traffic_days: 45,
          split_min_brain_bytes: 2048,
          merge_overlap: 0.6,
          retire_days: 120,
          hide_days: 60,
          max_decisions_per_run: 2,
          cooldown_days: 30,
          reversal_guard_days: 180,
          immunity_days: 45,
        },
      }),
      {
        mint_policy: 'open',
        hidden_areas: ['pets', '!health'],
        consolidation: {
          add_min_conversations: 7,
          add_window_days: 21,
          split_min_conversations: 4,
          split_traffic_days: 45,
          split_min_brain_bytes: 2048,
          merge_overlap: 0.6,
          retire_days: 120,
          hide_days: 60,
          max_decisions_per_run: 2,
          cooldown_days: 30,
          reversal_guard_days: 180,
          immunity_days: 45,
        },
      },
    );
  });

  it('mint_policy accepts exactly fixed/open; anything else drops the field', () => {
    assert.deepEqual(parseTopics({ mint_policy: 'fixed' }), { mint_policy: 'fixed' });
    assert.deepEqual(parseTopics({ mint_policy: 'open' }), { mint_policy: 'open' });
    // A block whose every field dropped is dropped WHOLE (drop-empty doctrine
    // — behaviorally identical: absent fields take the defaults).
    assert.equal(parseTopics({ mint_policy: 'FIXED' }), undefined);
    assert.equal(parseTopics({ mint_policy: 'auto' }), undefined);
    assert.equal(parseTopics({ mint_policy: 1 }), undefined);
  });

  it('the "!" visible-override prefix is preserved verbatim', () => {
    assert.deepEqual(parseTopics({ hidden_areas: ['!health', 'pets'] }), {
      hidden_areas: ['!health', 'pets'],
    });
  });

  it('hidden_areas non-array drops the field; non-string entries drop individually', () => {
    assert.equal(parseTopics({ hidden_areas: 'pets' }), undefined);
    const partial = parseTopics({ hidden_areas: ['pets', 7, null, '!money'] });
    assert.deepEqual(partial, { hidden_areas: ['pets', '!money'] });
  });

  it('consolidation numbers bounded (0, 3650]; merge_overlap in (0, 1]', () => {
    const out = parseTopics({
      consolidation: {
        add_min_conversations: 0,          // dropped: 0 not > 0
        add_window_days: -1,               // dropped: negative
        split_min_conversations: 4000,     // dropped: > 3650
        split_traffic_days: 3650,          // kept: boundary
        split_min_brain_bytes: '5',        // dropped: not a number
        merge_overlap: 0,                  // dropped: 0 not > 0
        retire_days: 1.5,                  // kept: finite number
        hide_days: 1,                      // kept: boundary
        max_decisions_per_run: 90,         // kept
        cooldown_days: Number.NaN,         // dropped: not finite
        reversal_guard_days: Number.POSITIVE_INFINITY, // dropped
        immunity_days: undefined,          // absent ⇒ untouched
      },
    });
    assert.deepEqual(out, {
      consolidation: {
        split_traffic_days: 3650,
        retire_days: 1.5,
        hide_days: 1,
        max_decisions_per_run: 90,
      },
    });
    // merge_overlap boundary: 1 is accepted, 1.0001 is not.
    assert.deepEqual(parseTopics({ consolidation: { merge_overlap: 1 } }), {
      consolidation: { merge_overlap: 1 },
    });
    assert.equal(parseTopics({ consolidation: { merge_overlap: 1.0001 } }), undefined);
  });

  it('a non-mapping consolidation block is ignored', () => {
    assert.equal(parseTopics({ consolidation: 'fast' }), undefined);
  });

  it('an empty block ⇒ undefined (drop-empty doctrine)', () => {
    assert.equal(parseTopics({}), undefined);
    assert.equal(parseTopics({ mint_policy: 'nope', hidden_areas: 3 }), undefined);
  });
});

describe('loadConfig wires topics (phase 4 §4.1)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('a topics: block in config.yaml lands on config.topics', async () => {
    await writeFile(
      join(dir, 'config.yaml'),
      [
        'workers:',
        '  - name: w1',
        '    command: echo',
        '    args: [x]',
        '    check: echo ok',
        'topics:',
        '  mint_policy: fixed',
        '  hidden_areas: ["pets", "!health"]',
      ].join('\n'),
      'utf8',
    );
    const config = await loadConfig();
    assert.deepEqual(config.topics, { mint_policy: 'fixed', hidden_areas: ['pets', '!health'] });
  });

  it('an absent topics: block ⇒ config.topics undefined (defaults bind at the consumer)', async () => {
    await writeFile(
      join(dir, 'config.yaml'),
      [
        'workers:',
        '  - name: w1',
        '    command: echo',
        '    args: [x]',
        '    check: echo ok',
      ].join('\n'),
      'utf8',
    );
    const config = await loadConfig();
    assert.equal(config.topics, undefined);
  });
});
