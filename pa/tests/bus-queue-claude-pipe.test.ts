/** WP-A (bus claude-pipe wave, 2026-09-28): the `claudePipe` registry field in
 *  pa/src/lib/bus-queue.ts — the Claude-family messaging-pipe path written by
 *  bus-session-start.py and consumed by bus-deliver's pipe arm.
 *
 *  `claudePipe` is optional-additive: rows registered without it carry no such
 *  key, and a non-string value is dropped at read time (same precedent as
 *  `endpoint`), never failing the read.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'fs/promises';
import { dirname } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  busRegistryPath,
  readBusRegistry,
  registerBusAddress,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';

// Synthetic pipe path (never a live IPC path): a realistic shape, stored opaquely.
const TEST_PIPE = '\\\\.\\pipe\\LOCAL\\cc-msg-testpipe';
const TEST_PIPE_NEXT = '\\\\.\\pipe\\LOCAL\\cc-msg-testpipe2';

describe('bus-queue-claude-pipe', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    _resetBusQueueForTest();
  });

  afterEach(async () => {
    _resetBusQueueForTest();
    await cleanup(dir);
  });

  it('register persists claudePipe on fresh create and round-trips through readBusRegistry', async () => {
    const addr = 'claude@repo';
    await registerBusAddress(addr, {
      capabilities: ['hooks', 'inject-claude-pipe'],
      worker: 'claude',
      nativeSessionId: 'sess-1',
      pid: 111,
      claudePipe: TEST_PIPE,
    });
    const registry = await readBusRegistry();
    assert.equal(
      (registry[addr] as { claudePipe?: string }).claudePipe,
      TEST_PIPE,
      'claudePipe round-trips through the registry file (parse keeps it)',
    );
  });

  it('a pipe-only change persists on idempotent re-registration (createdAt preserved)', async () => {
    const addr = 'claude@repo';
    await registerBusAddress(addr, {
      capabilities: ['hooks', 'inject-claude-pipe'],
      worker: 'claude',
      nativeSessionId: 'sess-1',
      pid: 111,
    });
    let registry = await readBusRegistry();
    const before = (registry[addr] as { createdAt: string }).createdAt;
    assert.ok(!('claudePipe' in (registry[addr] as unknown as Record<string, unknown>)), 'no pipe key before the pipe is known');

    // Same profile, same identity fields — ONLY the pipe is new (a SessionStart
    // fire that found the sessions file after a pipeless registration).
    // The idempotent-profile branch must not silently drop it.
    await registerBusAddress(addr, {
      capabilities: ['hooks', 'inject-claude-pipe'],
      worker: 'claude',
      nativeSessionId: 'sess-1',
      pid: 111,
      claudePipe: TEST_PIPE,
    });
    registry = await readBusRegistry();
    assert.equal(
      (registry[addr] as { claudePipe?: string }).claudePipe,
      TEST_PIPE,
      'pipe-only change must persist, not stay absent',
    );
    assert.equal(
      (registry[addr] as { createdAt: string }).createdAt,
      before,
      'createdAt preserved across the idempotent update',
    );

    // A changed pipe refreshes the same way.
    await registerBusAddress(addr, {
      capabilities: ['hooks', 'inject-claude-pipe'],
      worker: 'claude',
      nativeSessionId: 'sess-1',
      pid: 111,
      claudePipe: TEST_PIPE_NEXT,
    });
    registry = await readBusRegistry();
    assert.equal((registry[addr] as { claudePipe?: string }).claudePipe, TEST_PIPE_NEXT);
  });

  it('collision mint carries claudePipe to the discriminated row', async () => {
    await registerBusAddress('claude@repo', { capabilities: ['hooks'] });
    const r = await registerBusAddress('claude@repo', {
      capabilities: ['hooks', 'inject-claude-pipe'],
      worker: 'claude',
      pid: 222,
      claudePipe: TEST_PIPE,
    });
    assert.deepEqual(r, { address: 'claude@repo#1', discriminator: 1 });
    const registry = await readBusRegistry();
    assert.equal(
      (registry['claude@repo#1'] as { claudePipe?: string }).claudePipe,
      TEST_PIPE,
      'discriminated row carries the pipe',
    );
    assert.ok(!('claudePipe' in (registry['claude@repo'] as unknown as Record<string, unknown>)), 'base row untouched');
  });

  it('rows registered without claudePipe carry no such key (additive — old rows untouched)', async () => {
    const addr = 'claude@repo';
    await registerBusAddress(addr, { capabilities: ['hooks'], worker: 'claude', pid: 111 });
    const registry = await readBusRegistry();
    assert.ok(registry[addr], 'row registered');
    assert.ok(!('claudePipe' in (registry[addr] as unknown as Record<string, unknown>)), 'no claudePipe key when none was given');
  });

  it('parseBusRegistry drops a non-string claudePipe rather than failing the read', async () => {
    await mkdir(dirname(busRegistryPath()), { recursive: true });
    await writeFile(
      busRegistryPath(),
      JSON.stringify({
        'claude@repo': {
          capabilities: ['hooks'],
          worker: 'claude',
          pid: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          claudePipe: 123,
        },
      }),
      'utf8',
    );
    const registry = await readBusRegistry();
    assert.ok(registry['claude@repo'], 'row with a malformed claudePipe still reads');
    assert.ok(
      !('claudePipe' in (registry['claude@repo'] as unknown as Record<string, unknown>)),
      'non-string claudePipe is dropped like endpoint, not kept',
    );
  });
});
