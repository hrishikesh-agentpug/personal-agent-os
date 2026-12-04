/**
 * AI-353 — the reservations RELEASE path survives Windows write contention.
 * The observed failure (2026-09-25 arch-foundations wave): three builders'
 * `pa claim` releases hit persistent EPERM renaming reservations.json while
 * the store was written concurrently, so claims lingered until TTL self-expiry
 * instead of releasing. The fix retries the release write with backoff on the
 * EPERM/EACCES/EBUSY rename classes (the atomic-write retry pattern).
 *
 * The failure is injected through the release path's write seam
 * (`ReleaseOptions.writeStoreFn`) — EPERM-then-success — so the tests drive
 * the REAL mutate/lock/store machinery with only the atomic rename faked.
 */
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { createTempPaHome, cleanup } from './helpers.js';
import { claim, release, reservationsPath } from '../src/lib/reservations.js';
import { writeJsonAtomic } from '../src/lib/atomic-write.js';
import type { ReservationStore } from '../src/lib/reservations.js';

let dir: string;

const realWrite = (path: string, store: ReservationStore) => writeJsonAtomic(path, store, { spaces: 2 });

async function readStoreFile(): Promise<ReservationStore> {
  return JSON.parse(await readFile(reservationsPath(), 'utf8')) as ReservationStore;
}

/** A writeFn that fails the first `failTimes` calls with `code`, then delegates
 *  to the real atomic write. Counts every invocation. */
function flakyWrite(failTimes: number, code: string) {
  const state = { calls: 0 };
  const fn = async (path: string, store: ReservationStore): Promise<void> => {
    state.calls++;
    if (state.calls <= failTimes) {
      const err = new Error(`simulated ${code} on reservations.json rename`) as Error & { code: string };
      err.code = code;
      throw err;
    }
    return realWrite(path, store);
  };
  return { fn, state };
}

describe('reservations release — EPERM retry (AI-353)', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('EPERM-then-success: the release succeeds on the second write attempt and lands exactly once', async () => {
    const claimed = await claim({ paths: ['docs/a.md'], session: 't-release', note: 'wp' });
    assert.equal(claimed.ok, true);

    const flaky = flakyWrite(1, 'EPERM');
    const result = await release({
      id: claimed.reservation!.id,
      writeStoreFn: flaky.fn,
      writeRetries: 3,
      writeBaseDelayMs: 5,
      writeJitterMs: 0,
    });

    assert.equal(result.released, 1);
    assert.equal(flaky.state.calls, 2, 'first write fails with EPERM, second succeeds');

    const store = await readStoreFile();
    assert.equal(store.reservations.length, 0, 'the released row is gone from the store');
    assert.equal((store.released ?? []).filter((e) => e.id === claimed.reservation!.id).length, 1,
      'exactly ONE release-ledger entry — the retry re-ran against a freshly-read store, never double-appends');
  });

  it('EACCES and EBUSY are retried on the same terms as EPERM', async () => {
    for (const code of ['EACCES', 'EBUSY']) {
      const claimed = await claim({ paths: [`docs/${code}.md`], session: 't-release', note: 'wp' });
      const flaky = flakyWrite(1, code);
      const result = await release({
        id: claimed.reservation!.id,
        writeStoreFn: flaky.fn,
        writeRetries: 3,
        writeBaseDelayMs: 5,
        writeJitterMs: 0,
      });
      assert.equal(result.released, 1, `${code} must be retried`);
      assert.equal(flaky.state.calls, 2);
    }
  });

  it('a non-contention error is NOT retried — it propagates on the first attempt', async () => {
    const claimed = await claim({ paths: ['docs/b.md'], session: 't-release', note: 'wp' });
    let calls = 0;
    await assert.rejects(
      () => release({
        id: claimed.reservation!.id,
        writeStoreFn: async () => { calls++; throw new Error('boom — not a rename contention class'); },
        writeRetries: 3,
        writeBaseDelayMs: 5,
        writeJitterMs: 0,
      }),
      /boom/,
    );
    assert.equal(calls, 1, 'non-EPERM/EACCES/EBUSY failures must fail fast');
    const store = await readStoreFile();
    assert.equal(store.reservations.length, 1, 'the row survives a failed release');
  });

  it('exhausted retries: every attempt EPERMs → the release rejects and the row survives', async () => {
    const claimed = await claim({ paths: ['docs/c.md'], session: 't-release', note: 'wp' });
    const flaky = flakyWrite(99, 'EPERM');
    await assert.rejects(
      () => release({
        id: claimed.reservation!.id,
        writeStoreFn: flaky.fn,
        writeRetries: 3,
        writeBaseDelayMs: 5,
        writeJitterMs: 0,
      }),
      (err: any) => err?.code === 'EPERM',
    );
    assert.equal(flaky.state.calls, 3, 'exactly writeRetries attempts, then the error surfaces');
    const store = await readStoreFile();
    assert.equal(store.reservations.length, 1, 'the row survives — TTL/gc remains the bound');
    assert.equal((store.released ?? []).length, 0, 'no ledger entry for a release that never committed');
  });

  it('an uncontended release writes once and needs no retry', async () => {
    const claimed = await claim({ paths: ['docs/d.md'], session: 't-release', note: 'wp' });
    let calls = 0;
    const result = await release({
      id: claimed.reservation!.id,
      writeStoreFn: async (p, s) => { calls++; return realWrite(p, s); },
    });
    assert.equal(result.released, 1);
    assert.equal(calls, 1);
  });
});
