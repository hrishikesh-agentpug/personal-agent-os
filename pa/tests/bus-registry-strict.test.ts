import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { readBusRegistry, readBusRegistryStrict, writeBusRegistry } from '../src/lib/bus-queue.js';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('readBusRegistryStrict', () => {
  it('returns {} for a missing file and throws for malformed JSON', async () => {
    const empty = await readBusRegistryStrict();
    assert.deepEqual(empty, {});

    await mkdir(join(tempDir, 'queues'), { recursive: true });
    await writeFile(join(tempDir, 'queues', 'registry.json'), '{ not json', 'utf8');
    await assert.rejects(() => readBusRegistryStrict());
  });
});

describe('readBusRegistry', () => {
  it('still returns {} for malformed JSON and the same rows as the strict reader for a valid file', async () => {
    await mkdir(join(tempDir, 'queues'), { recursive: true });
    await writeFile(join(tempDir, 'queues', 'registry.json'), 'not even json {', 'utf8');
    const lenient = await readBusRegistry();
    assert.deepEqual(lenient, {});

    await writeBusRegistry({
      'claude@repo': { capabilities: ['hooks'], pid: 123, createdAt: new Date().toISOString() },
    });
    const strict = await readBusRegistryStrict();
    const again = await readBusRegistry();
    assert.deepEqual(again, strict);
    assert.ok(again['claude@repo']);
  });
});
