// W5 WP-1 gate G1.3 — seedPwaInboxLane (D7).
//  * empty registry ⇒ 'seeded' + the exact ops row
//  * pre-existing 0_0 with a foreign field ⇒ 'present' + foreign field
//    survives verbatim
//  * strict-parse failure ⇒ throw, file untouched

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { seedPwaInboxLane, readTopicRegistry } from '../src/lib/topic-registry.js';

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), 'pa-seed-'));
}

describe('seedPwaInboxLane', () => {
  it('empty registry ⇒ seeded + the exact ops row', async () => {
    const dir = freshDir();
    try {
      const registryPath = join(dir, 'telegram-topic-names.json');
      const result = await seedPwaInboxLane(registryPath);
      assert.equal(result, 'seeded');

      const raw = JSON.parse(readFileSync(registryPath, 'utf8'));
      assert.deepEqual(raw['0']?.['0'], {
        name: 'Inbox',
        channel: 'pwa',
        kind: 'ops',
        seed_id: 'pwa-inbox',
        tokens: [],
        hidden: false,
      });
      // The typed parser sees it too (kind:'ops' ⇒ never a route candidate).
      const entries = readTopicRegistry(registryPath);
      const seeded = entries.find((e) => e.key === '0_0');
      assert.ok(seeded);
      assert.equal(seeded.channel, 'pwa');
      assert.equal(seeded.kind, 'ops');
      assert.equal(seeded.seedId, 'pwa-inbox');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a MISSING registry file ⇒ seeded (ensure creates it as {})', async () => {
    const dir = freshDir();
    try {
      const registryPath = join(dir, 'telegram-topic-names.json');
      assert.equal(existsSync(registryPath), false);
      assert.equal(await seedPwaInboxLane(registryPath), 'seeded');
      const raw = JSON.parse(readFileSync(registryPath, 'utf8'));
      assert.equal(raw['0']?.['0']?.name, 'Inbox');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pre-existing 0_0 with a foreign field ⇒ present + foreign field survives verbatim', async () => {
    const dir = freshDir();
    try {
      const registryPath = join(dir, 'telegram-topic-names.json');
      const preexisting = {
        '0': {
          '0': { name: 'My Inbox', channel: 'pwa', kind: 'ops', foreign_field: 'KEEP-ME' },
          '3': { name: 'Chatter', channel: 'pwa' },
        },
      };
      writeFileSync(registryPath, JSON.stringify(preexisting, null, 2), 'utf8');
      const result = await seedPwaInboxLane(registryPath);
      assert.equal(result, 'present');
      const raw = JSON.parse(readFileSync(registryPath, 'utf8'));
      assert.equal(raw['0']['0'].foreign_field, 'KEEP-ME', 'foreign field survives verbatim');
      assert.equal(raw['0']['0'].name, 'My Inbox', 'the pre-existing row is untouched');
      assert.equal(raw['0']['3'].name, 'Chatter');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('corrupt registry ⇒ strict-parse throw, file untouched', async () => {
    const dir = freshDir();
    try {
      const registryPath = join(dir, 'telegram-topic-names.json');
      const corrupt = '{"0": {"0": broken';
      writeFileSync(registryPath, corrupt, 'utf8');
      await assert.rejects(() => seedPwaInboxLane(registryPath), /malformed inside seed/);
      assert.equal(readFileSync(registryPath, 'utf8'), corrupt, 'the corrupt file must be untouched');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a non-object chat "0" bucket ⇒ throw, file untouched', async () => {
    const dir = freshDir();
    try {
      const registryPath = join(dir, 'telegram-topic-names.json');
      writeFileSync(registryPath, '{"0": 5}', 'utf8');
      await assert.rejects(() => seedPwaInboxLane(registryPath), /bucket "0" is not an object/);
      assert.equal(readFileSync(registryPath, 'utf8'), '{"0": 5}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
