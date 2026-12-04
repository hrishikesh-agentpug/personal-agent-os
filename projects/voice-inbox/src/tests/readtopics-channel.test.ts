/**
 * readTopics channel-wave W1 fields (2026-09-25): the registry entry's
 * optional channel + R1 taxonomy fields (kind/seed_id/lineage/tokens/hidden)
 * surface through readTopics with the same closed-enum/type tolerance the pa
 * parser applies — present in the file ⇒ populated, absent or legacy
 * bare-string ⇒ spread-omitted (never an `undefined` own-key), invalid-typed
 * ⇒ dropped without throwing.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTopics } from '../routes.js';

function withRegistry(registry: unknown, fn: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-topics-'));
  try {
    const path = join(dir, 'telegram-topic-names.json');
    writeFileSync(path, JSON.stringify(registry));
    fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('readTopics channel fields', () => {
  it('surfaces all six optional fields when the file carries them', () => {
    withRegistry({
      '-100111': {
        '1040': {
          name: 'Reports',
          description: 'report tasks',
          channel: 'pwa',
          kind: 'bucket',
          seed_id: 'seed-7',
          lineage: { parent: '-100111_0', splitAt: '2026-09-25T00:00:00Z' },
          tokens: ['report', 'weekly'],
          hidden: true,
        },
      },
    }, (path) => {
      const topics = readTopics(path);
      assert.equal(topics.length, 1);
      const t = topics[0];
      assert.equal(t.key, '-100111_1040');
      assert.equal(t.label, 'Reports');
      assert.equal(t.description, 'report tasks');
      assert.equal(t.channel, 'pwa');
      assert.equal(t.kind, 'bucket');
      assert.equal(t.seed_id, 'seed-7');
      assert.deepEqual(t.lineage, { parent: '-100111_0', splitAt: '2026-09-25T00:00:00Z' });
      assert.deepEqual(t.tokens, ['report', 'weekly']);
      assert.equal(t.hidden, true);
    });
  });

  it('a legacy bare-string entry surfaces none of the new fields', () => {
    withRegistry({ '-100111': { '1040': 'Reports' } }, (path) => {
      const [t] = readTopics(path);
      assert.equal(t.key, '-100111_1040');
      // Legacy shape: readTopics falls back to the thread id as the label —
      // the bare string is never read as a name (pre-existing behavior).
      // deepStrictEqual would catch a materialized `undefined` own-key.
      assert.deepEqual(t, { key: '-100111_1040', label: '1040' });
    });
  });

  it('a dict entry without the fields stays minimal', () => {
    withRegistry({ '-100111': { '1040': { name: 'Reports' } } }, (path) => {
      const [t] = readTopics(path);
      assert.deepEqual(t, { key: '-100111_1040', label: 'Reports' });
    });
  });

  it('invalid-typed fields drop instead of throwing', () => {
    withRegistry({
      '-100111': {
        '1040': {
          name: 'Reports',
          channel: 'carrier-pigeon',     // closed enum — drops
          kind: 42,                      // wrong type — drops
          seed_id: 7,                    // wrong type — drops
          lineage: 'not-an-object',      // wrong shape — drops
          tokens: ['ok', 5],             // mixed array — drops
          hidden: 'yes',                 // wrong type — drops
        },
      },
    }, (path) => {
      const [t] = readTopics(path);
      assert.deepEqual(t, { key: '-100111_1040', label: 'Reports' });
    });
  });

  it('telegram channel surfaces through', () => {
    withRegistry({ '-100111': { '1': { name: 'Ops', channel: 'telegram' } } }, (path) => {
      const [t] = readTopics(path);
      assert.equal(t.channel, 'telegram');
      assert.deepEqual(t, { key: '-100111_1', label: 'Ops', channel: 'telegram' });
    });
  });
});
