import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { mintConversation } from '../src/lib/conversation-mint.js';
import { withTopicRegistryLock, ensureRegistryFile } from '../src/lib/topic-registry-lock.js';
import { topicRegistryPath } from '../src/lib/topic-registry.js';
import { DEFAULT_CHANNELS, resolveChannels, resolveMintChannel } from '../src/lib/channels.js';

function readReg(home: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(home, 'telegram-topic-names.json'), 'utf8'));
}

describe('mintConversation', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pa-mint-'));
    process.env.PA_HOME = home;
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('pwa mint on an empty registry mints 0_0 with the pinned entry shape', async () => {
    const r = await mintConversation({ name: 'Inbox', channel: 'pwa', mintClass: 'system' });
    assert.deepEqual(r, { key: '0_0', chatId: '0', threadId: 0, channel: 'pwa', status: 'minted' });
    assert.deepEqual(readReg(home)['0']['0'], { name: 'Inbox', channel: 'pwa' });
  });

  it('a second pwa mint allocates the next seq', async () => {
    await mintConversation({ name: 'One', channel: 'pwa', mintClass: 'system' });
    const r = await mintConversation({ name: 'Two', channel: 'pwa', mintClass: 'system' });
    assert.equal(r.key, '0_1');
    assert.equal(r.threadId, 1);
  });

  it('same-name pwa mint is reused, case-insensitive, one entry', async () => {
    await mintConversation({ name: 'Gate Lane', channel: 'pwa', mintClass: 'system' });
    const r = await mintConversation({ name: 'gate lane', channel: 'pwa', mintClass: 'system' });
    assert.equal(r.status, 'reused');
    assert.equal(r.key, '0_0');
    assert.equal(Object.keys(readReg(home)['0']).length, 1);
  });

  it('omitted description writes no description key; supplied description lands', async () => {
    await mintConversation({ name: 'Plain', channel: 'pwa', mintClass: 'system' });
    assert.equal('description' in (readReg(home)['0']['0'] as object), false);
    await mintConversation({ name: 'Doc', channel: 'pwa', description: 'for docs', mintClass: 'system' });
    assert.deepEqual(readReg(home)['0']['1'], { name: 'Doc', channel: 'pwa', description: 'for docs' });
  });

  it('a corrupt registry inside a mint throws and leaves the file untouched', async () => {
    writeFileSync(join(home, 'telegram-topic-names.json'), '{corrupt!', 'utf8');
    await assert.rejects(() => mintConversation({ name: 'X', channel: 'pwa', mintClass: 'system' }));
    assert.equal(readFileSync(join(home, 'telegram-topic-names.json'), 'utf8'), '{corrupt!');
  });

  it('two racing in-process pwa mints allocate distinct seqs', async () => {
    const [a, b] = await Promise.all([
      mintConversation({ name: 'A', channel: 'pwa', mintClass: 'system' }),
      mintConversation({ name: 'B', channel: 'pwa', mintClass: 'system' }),
    ]);
    const keys = [a.key, b.key].sort();
    assert.deepEqual(keys, ['0_0', '0_1']);
    assert.equal(Object.keys(readReg(home)['0']).length, 2);
  });

  it('two spawned CLIs racing mint distinct seqs (cross-process lock)', async () => {
    const paJs = join(__dirname, '..', 'bin', 'pa.js');
    const run = (name: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [paJs, 'conversation', 'mint', '--channel', 'pwa', '--name', name], {
        env: { ...process.env, PA_HOME: home },
        windowsHide: true,
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (code) => resolve({ code, out, err }));
    });
    const [ra, rb] = await Promise.all([run('SpawnA'), run('SpawnB')]);
    assert.equal(ra.code, 0, ra.err);
    assert.equal(rb.code, 0, rb.err);
    const keys = [ra.out.trim().split(' ')[1], rb.out.trim().split(' ')[1]].sort();
    assert.deepEqual(keys, ['0_0', '0_1']);
  });

  it('telegram mint arm is GONE: a telegram channel request refuses at the mint spine (WP-12)', async () => {
    await assert.rejects(
      () => mintConversation({ name: 'Tg Lane', channel: 'telegram', mintClass: 'system' }),
      /cannot mint|only 'pwa'/,
    );
  });
});

describe('mintConversation hardening (verifier wave-1 fixes)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pa-minth-'));
    process.env.PA_HOME = home;
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('F1: a staggered pwa mint fired during a held section is never lost — no duplicate seqs', async () => {
    // B reaches mintConversation while the holder sits INSIDE its critical
    // section with a stale in-memory read (bounded hold — long enough for B's
    // unsynchronized write to land, short enough to keep the test fast). The
    // heldSections bug ran B's section unsynchronized; the holder's stale
    // write-back then erased B's entry and the next mint RE-minted the same
    // seq.
    const file = topicRegistryPath();
    await ensureRegistryFile();
    let enteredA!: () => void;
    const enteredAP = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    const holder = withTopicRegistryLock(async () => {
      // A legit lock-holding writer: fresh read INSIDE the lock, then hold
      // (a slow merge) while a foreign mint knocks — its write must survive.
      const reg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      enteredA();
      await new Promise((resolve) => setTimeout(resolve, 400));
      writeFileSync(file, JSON.stringify(reg, null, 2), 'utf8');
      return 'held';
    });
    await enteredAP; // holder is inside its section, lock held, stale read in hand
    const b = await mintConversation({ name: 'B', channel: 'pwa', mintClass: 'system' });
    assert.equal(await holder, 'held');
    assert.equal(b.key, '0_0');
    assert.deepEqual(
      JSON.parse(readFileSync(file, 'utf8'))['0']?.['0'],
      { name: 'B', channel: 'pwa' },
      "B's minted entry must survive the holder's write",
    );
    const c = await mintConversation({ name: 'C', channel: 'pwa', mintClass: 'system' });
    assert.equal(c.key, '0_1', 'next seq after a serialized mint — never a re-minted 0_0');
    assert.equal(Object.keys(JSON.parse(readFileSync(file, 'utf8'))['0']).length, 2);
  });

  it('F4: a mint on a registryPath seam locks the SEAM file — held seam lock rejects; default file untouched', async () => {
    const seam = join(home, 'seam-registry.json');
    writeFileSync(seam, '{}', 'utf8');
    const r = await mintConversation({ name: 'Seam Lane', channel: 'pwa', registryPath: seam, mintClass: 'system' });
    assert.equal(r.key, '0_0');
    assert.deepEqual(JSON.parse(readFileSync(seam, 'utf8'))['0']['0'], { name: 'Seam Lane', channel: 'pwa' });
    assert.equal(existsSync(`${seam}.lock`), false, 'lock dir removed on release');
    assert.equal(existsSync(topicRegistryPath()), false, 'seam mint must not create the default registry');
    // A lock held on the seam file serializes the mint: ELOCKED rejection.
    const release = await lockfile.lock(seam, { stale: 5_000 });
    try {
      await assert.rejects(
        () => mintConversation({ name: 'Blocked', channel: 'pwa', registryPath: seam, mintClass: 'system' }),
      );
    } finally {
      await release();
    }
  });

  it('F5: a non-object chat bucket refuses — never {}-replaces a malformed registry', async () => {
    const file = topicRegistryPath();
    writeFileSync(file, JSON.stringify({ '0': 5 }), 'utf8');
    await assert.rejects(
      () => mintConversation({ name: 'X', channel: 'pwa', mintClass: 'system' }),
      /malformed|non-object/i,
    );
    assert.equal(readFileSync(file, 'utf8'), JSON.stringify({ '0': 5 }), 'file untouched');
  });

  it('F5: a telegram channel request refuses before any registry IO (the transport died at WP-12)', async () => {
    await assert.rejects(
      () => mintConversation({ name: 'X', channel: 'telegram', mintClass: 'system' }),
      /cannot mint|only 'pwa'/,
    );
  });

  it('F5: a non-string / empty name refuses cleanly (no raw TypeError, no write)', async () => {
    const file = topicRegistryPath();
    await assert.rejects(
      () => mintConversation({ name: 42 as unknown as string, channel: 'pwa', mintClass: 'system' }),
      (err: unknown) => !(err instanceof TypeError) && /name/i.test((err as Error).message),
      'a non-string name must refuse with a clean Error, not a raw TypeError',
    );
    await assert.rejects(
      () => mintConversation({ name: '   ', channel: 'pwa', mintClass: 'system' }),
      /name/i,
    );
    assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : '{}', '{}');
  });
});

describe('resolveMintChannel — pwa-only (python-twin edges, WP-06/WP-09 unified 2026-11-14)', () => {
  it('requested telegram ⇒ null ALWAYS (refused)', () => {
    assert.equal(resolveMintChannel('telegram', { pwa: { enabled: true } }), null);
    assert.equal(resolveMintChannel('telegram', { pwa: { enabled: false } }), null);
    assert.equal(resolveMintChannel('telegram', {}), null);
    assert.equal(resolveMintChannel('telegram', undefined), null);
  });

  it('requested pwa: enabled (literal-false doctrine) ⇒ pwa; literally-disabled ⇒ null', () => {
    assert.equal(resolveMintChannel('pwa', {}), 'pwa');
    assert.equal(resolveMintChannel('pwa', { pwa: {} }), 'pwa');
    assert.equal(resolveMintChannel('pwa', { pwa: { enabled: true } }), 'pwa');
    assert.equal(resolveMintChannel('pwa', { pwa: { enabled: false } }), null);
  });

  it('absent request + absent default ⇒ pwa (the new DEFAULT_CHANNELS default)', () => {
    assert.equal(resolveMintChannel(undefined, undefined), 'pwa');
    assert.equal(resolveMintChannel(undefined, {}), 'pwa');
    // explicit null == absent (the python twin's None arm)
    assert.equal(resolveMintChannel(undefined, { default_mint_channel: null as unknown as 'pwa' }), 'pwa');
  });

  it('absent request + default pwa ⇒ pwa', () => {
    assert.equal(resolveMintChannel(undefined, { default_mint_channel: 'pwa' }), 'pwa');
  });

  it('absent request + default telegram ⇒ null (refused)', () => {
    assert.equal(resolveMintChannel(undefined, { default_mint_channel: 'telegram' }), null);
  });

  it('absent request + garbage default ⇒ null (refused — no fallback channel exists)', () => {
    assert.equal(
      resolveMintChannel(undefined, { default_mint_channel: 'matrix' as unknown as 'pwa' }),
      null,
    );
  });

  it('demote arm deleted: absent request + literally-disabled pwa ⇒ null (never demotes)', () => {
    const block = { default_mint_channel: 'pwa' as const, pwa: { enabled: false } };
    assert.equal(resolveMintChannel(undefined, block), null);
  });
});
