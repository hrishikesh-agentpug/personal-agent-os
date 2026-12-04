import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import lockfile from 'proper-lockfile';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureRegistryFile,
  withTopicRegistryLock,
} from '../src/lib/topic-registry-lock.js';
import { readTopicRegistry, topicRegistryPath } from '../src/lib/topic-registry.js';

describe('topic-registry lock', () => {
  let home: string;
  let path: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pa-reglock-'));
    process.env.PA_HOME = home;
    path = topicRegistryPath();
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('a held lock makes withTopicRegistryLock reject after retries (fail-loud)', async () => {
    await ensureRegistryFile();
    const release = await lockfile.lock(path, { stale: 5_000 });
    try {
      await assert.rejects(
        () => withTopicRegistryLock(async () => 'must-not-run'),
        // ELOCKED after retry exhaustion — a rejection, never a silent run.
      );
      // The lock dir is still the external hold's — never stolen by us.
      assert.equal(readFileSync(path, 'utf8'), '{}');
    } finally {
      await release();
    }
  });

  it('readers never take the lock — readTopicRegistry returns under a held lock', async () => {
    await ensureRegistryFile();
    const release = await lockfile.lock(path, { stale: 5_000 });
    try {
      // Lock-free by contract: resolves immediately, no ELOCKED wait.
      assert.deepEqual(readTopicRegistry(), []);
    } finally {
      await release();
    }
  });

  it('a nested withTopicRegistryLock inside its own section runs fn directly', async () => {
    const out = await withTopicRegistryLock(async () => {
      return withTopicRegistryLock(async () => 'inner-ran');
    });
    assert.equal(out, 'inner-ran');
  });

  it('ensureRegistryFile creates the file as {} that a writer can parse', async () => {
    await ensureRegistryFile();
    assert.equal(readFileSync(path, 'utf8'), '{}');
    await withTopicRegistryLock(async () => {
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {});
    });
    // Idempotent: an existing file is left untouched.
    await ensureRegistryFile();
    assert.equal(readFileSync(path, 'utf8'), '{}');
  });

  it('F1 regression — a caller fired DURING a held section serializes, never runs unsynchronized', async () => {
    // Reproduces the verifier probe: a concurrent caller (a different async
    // context — NOT a nested call) that reaches withTopicRegistryLock while
    // another section is held must queue on the mutex. The old module-level
    // `heldSections > 0 → run fn()` check ran B's section synchronously,
    // fully unsynchronized — proven to mint duplicate 0_0 seqs.
    const order: string[] = [];
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let enteredA!: () => void;
    const enteredAP = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    const a = withTopicRegistryLock(async () => {
      order.push('a-in');
      enteredA();
      await holdGate;
      order.push('a-out');
    });
    await enteredAP; // A is inside its critical section, lock held
    const b = withTopicRegistryLock(async () => {
      order.push('b-in');
      order.push('b-out');
    });
    // Give B every chance to sneak in early — with the bug its fn ran
    // SYNCHRONOUSLY on call; one loop turn is enough, take five.
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(order, ['a-in'], `b entered before a released (turn ${i})`);
    }
    releaseHold();
    await Promise.all([a, b]);
    assert.deepEqual(order, ['a-in', 'a-out', 'b-in', 'b-out']);
  });

  it('a nested call for a DIFFERENT target refuses — the outer lock does not cover it', async () => {
    const seam = join(home, 'seam-registry.json');
    await withTopicRegistryLock(async () => {
      await assert.rejects(
        withTopicRegistryLock(async () => 'wrong-target', seam),
        /different target|does not cover/i,
      );
      return 'outer-done';
    });
  });

  it('the lock target follows the caller path — locks <path>.lock, ensures <path>, never the default', async () => {
    const seam = join(home, 'seam-registry.json');
    writeFileSync(seam, '{}', 'utf8');
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let enteredA!: () => void;
    const enteredAP = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    const a = withTopicRegistryLock(async () => {
      enteredA();
      await holdGate;
      return 'a';
    }, seam);
    await enteredAP;
    assert.equal(existsSync(`${seam}.lock`), true, 'lock dir sits beside the target file');
    const b = withTopicRegistryLock(async () => 'b', seam);
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    releaseHold();
    const ra = await a;
    const rb = await b;
    assert.equal(ra, 'a');
    assert.equal(rb, 'b');
    assert.equal(existsSync(`${seam}.lock`), false, 'lock dir removed on release');
    assert.equal(readFileSync(seam, 'utf8'), '{}');
    assert.equal(existsSync(path), false, 'default registry file untouched by a seam-target lock');
  });
});
