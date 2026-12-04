import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  readReviewsStore,
  quarantineCorruptReviewsStore,
  mutateReviewsStore,
  activeGrants,
  pruneReviewsStore,
  recordReview,
  setReviewFields,
  appendReviewDecision,
  acquireReviewLease,
  releaseReviewLease,
  addSubsystemGrant,
  consumeSubsystemGrants,
  reviewsPath,
  ReviewsStoreCorruptError,
  type ReviewsStore,
  type ReviewRecord,
  type SubsystemGrant,
} from '../src/lib/self-improver-reviews.js';

let dir: string;

beforeEach(async () => {
  dir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(dir);
});

const DAY_MS = 24 * 60 * 60 * 1000;

// This suite pins the configured offset its date mirrors hardcode (5.5 h):
// the src side reads PA_TZ_OFFSET_MINUTES at call time, so both sides must
// agree. node --test gives each file its own process — nothing to restore.
process.env.PA_TZ_OFFSET_MINUTES = '330';


/** Today's IST calendar date as YYYY-MM-DD (the store's istDateOf convention,
 *  mirrored locally so the Date.now()-based paths get a relative fixture). */
function istToday(): string {
  // Mirror of todayIST() at the offset this suite pins above (330).
  return new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
}

/** A UTC ms that lands on the given local date at noon at the pinned 330 offset (safely within the day). */
function msForIstDate(istDate: string): number {
  const [y, m, d] = istDate.split('-').map(Number);
  return Date.UTC(y, m - 1, d, 6, 30);
}

function makeReview(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    date: '2026-09-28',
    tenant_id: 'tenant-1',
    conversation_id: 'vi-0123456789ab',
    task_id: 'vi-0123456789ac',
    request_id: 'ir-0123456789ad',
    title: 'Nightly review · 28 Sep',
    opened_at: '2026-09-28T12:00:00.000Z',
    status: 'pending',
    items: [{ step: 1, kind: 'applied-change', key: '2026-09-20T10:00:00.000Z', label: 'Change to Reminders' }],
    carried: 0,
    decisions: [],
    lease: null,
    ...overrides,
  };
}

function makeGrant(overrides: Partial<SubsystemGrant> = {}): SubsystemGrant {
  return {
    family: 'sys-delivery-dlq-churn',
    code_target_at_grant: null,
    granted_at: '2026-09-28T12:00:00.000Z',
    granted_date: '2026-09-28',
    expires_after_nights: 3,
    decided_via: 'pwa',
    decision_ref: 'ir-0123456789ad',
    ...overrides,
  };
}

describe('self-improver-reviews store', () => {
  describe('readReviewsStore', () => {
    it('returns an empty store with corrupt:false when the file is missing', async () => {
      const read = await readReviewsStore(dir);
      assert.equal(read.corrupt, false);
      assert.deepEqual(read.store, { version: 1, reviews: {}, grants: [] });
    });

    it('returns an empty store with corrupt:false when the file is the empty v1 doc', async () => {
      await recordReview(dir, makeReview());
      const read = await readReviewsStore(dir);
      assert.equal(read.corrupt, false);
      assert.ok(read.store.reviews['2026-09-28']);
    });

    it('flags bad JSON as corrupt', async () => {
      await writeFile(reviewsPath(dir), '{ not valid json', 'utf8');
      const read = await readReviewsStore(dir);
      assert.equal(read.corrupt, true);
      assert.deepEqual(read.store, { version: 1, reviews: {}, grants: [] });
    });

    it('flags a wrong version as corrupt', async () => {
      await writeFile(reviewsPath(dir), JSON.stringify({ version: 2, reviews: {}, grants: [] }), 'utf8');
      const read = await readReviewsStore(dir);
      assert.equal(read.corrupt, true);
    });

    it('flags non-object reviews as corrupt', async () => {
      await writeFile(reviewsPath(dir), JSON.stringify({ version: 1, reviews: [], grants: [] }), 'utf8');
      const read = await readReviewsStore(dir);
      assert.equal(read.corrupt, true);
    });

    it('flags non-array grants as corrupt', async () => {
      await writeFile(reviewsPath(dir), JSON.stringify({ version: 1, reviews: {}, grants: {} }), 'utf8');
      const read = await readReviewsStore(dir);
      assert.equal(read.corrupt, true);
    });

    it('flags a review missing a string field as corrupt', async () => {
      const bad = makeReview({ title: undefined as unknown as string });
      await writeFile(reviewsPath(dir), JSON.stringify({ version: 1, reviews: { '2026-09-28': bad }, grants: [] }), 'utf8');
      const read = await readReviewsStore(dir);
      assert.equal(read.corrupt, true);
    });
  });

  describe('recordReview round trip', () => {
    it('records a review and reads it back', async () => {
      const review = makeReview();
      assert.equal(await recordReview(dir, review), true);
      const read = await readReviewsStore(dir);
      assert.equal(read.corrupt, false);
      assert.deepEqual(read.store.reviews['2026-09-28'], review);
    });

    it('returns false when the date key already exists', async () => {
      await recordReview(dir, makeReview());
      assert.equal(await recordReview(dir, makeReview()), false);
    });
  });

  describe('corrupt store', () => {
    it('mutate throws ReviewsStoreCorruptError WITHOUT writing (bytes unchanged)', async () => {
      const path = reviewsPath(dir);
      const corrupt = '{ this is not valid json';
      await writeFile(path, corrupt, 'utf8');
      await assert.rejects(() => recordReview(dir, makeReview()), ReviewsStoreCorruptError);
      // also via the raw mutate entry point
      await assert.rejects(() => mutateReviewsStore(dir, () => undefined), ReviewsStoreCorruptError);
      assert.equal(await readFile(path, 'utf8'), corrupt);
    });

    it('quarantine renames the corrupt file with bytes preserved', async () => {
      const path = reviewsPath(dir);
      const corrupt = '{ this is not valid json';
      await writeFile(path, corrupt, 'utf8');
      const dest = await quarantineCorruptReviewsStore(dir, Date.now());
      assert.ok(dest);
      assert.equal(await readFile(dest, 'utf8'), corrupt);
      // the original path is gone
      await assert.rejects(() => readFile(path, 'utf8'));
    });

    it('quarantine returns null when there is no file', async () => {
      assert.equal(await quarantineCorruptReviewsStore(dir, Date.now()), null);
    });
  });

  describe('parallel appends', () => {
    it('10 concurrent appendReviewDecision calls all persist', async () => {
      await recordReview(dir, makeReview());
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          appendReviewDecision(dir, '2026-09-28', {
            step: i + 1,
            choice: 'keep',
            outcome: 'applied',
            text: `decision ${i}`,
            at: new Date().toISOString(),
          }),
        ),
      );
      assert.ok(results.every(Boolean));
      const read = await readReviewsStore(dir);
      assert.equal(read.store.reviews['2026-09-28'].decisions.length, 10);
    });

    it('appendReviewDecision is a no-op when the step already has a decision', async () => {
      await recordReview(dir, makeReview());
      const decision = { step: 1, choice: 'keep', outcome: 'applied' as const, text: 't', at: new Date().toISOString() };
      assert.equal(await appendReviewDecision(dir, '2026-09-28', decision), true);
      assert.equal(await appendReviewDecision(dir, '2026-09-28', decision), false);
      const read = await readReviewsStore(dir);
      assert.equal(read.store.reviews['2026-09-28'].decisions.length, 1);
    });
  });

  describe('setReviewFields', () => {
    it('merges fields into an existing review', async () => {
      await recordReview(dir, makeReview());
      assert.equal(await setReviewFields(dir, '2026-09-28', { status: 'closed', closed_at: '2026-09-28T13:00:00.000Z' }), true);
      const read = await readReviewsStore(dir);
      assert.equal(read.store.reviews['2026-09-28'].status, 'closed');
      assert.equal(read.store.reviews['2026-09-28'].closed_at, '2026-09-28T13:00:00.000Z');
    });

    it('returns false when the review does not exist', async () => {
      assert.equal(await setReviewFields(dir, '2026-09-28', { status: 'closed' }), false);
    });
  });

  describe('activeGrants', () => {
    it('a grant is active from its granted date through granted_date + 3 (configured local)', () => {
      const store: ReviewsStore = { version: 1, reviews: {}, grants: [makeGrant({ granted_date: '2026-09-28' })] };
      const base = msForIstDate('2026-09-28');
      assert.equal(activeGrants(store, base).length, 1);           // D
      assert.equal(activeGrants(store, base + DAY_MS).length, 1);  // D+1
      assert.equal(activeGrants(store, base + 2 * DAY_MS).length, 1); // D+2
      assert.equal(activeGrants(store, base + 3 * DAY_MS).length, 1); // D+3
      assert.equal(activeGrants(store, base + 4 * DAY_MS).length, 0); // D+4 — expired
    });

    it('a consumed grant is not active', () => {
      const store: ReviewsStore = {
        version: 1,
        reviews: {},
        grants: [makeGrant({ granted_date: '2026-09-28', consumed_at: '2026-09-28T13:00:00.000Z', consumed_by: 'test' })],
      };
      assert.equal(activeGrants(store, msForIstDate('2026-09-28')).length, 0);
    });
  });

  describe('pruneReviewsStore', () => {
    it('drops old terminal reviews, keeps old pending ones and recent ones', () => {
      const store: ReviewsStore = {
        version: 1,
        reviews: {
          '2026-08-01': makeReview({ date: '2026-08-01', status: 'closed' }),
          '2026-09-28': makeReview({ date: '2026-09-28', status: 'closed' }),
          '2026-08-02': makeReview({ date: '2026-08-02', status: 'pending' }),
        },
        grants: [],
      };
      const pruned = pruneReviewsStore(store, msForIstDate('2026-09-28'));
      assert.equal(pruned.reviews['2026-08-01'], undefined); // old + terminal → dropped
      assert.ok(pruned.reviews['2026-09-28']);               // recent + terminal → kept
      assert.ok(pruned.reviews['2026-08-02']);               // old + pending → kept
    });

    it('drops consumed/expired grants older than 30 d, keeps recent and active ones', () => {
      const store: ReviewsStore = {
        version: 1,
        reviews: {},
        grants: [
          makeGrant({ granted_at: '2026-08-01T12:00:00.000Z', granted_date: '2026-08-01', consumed_at: '2026-08-02T12:00:00.000Z' }), // consumed + old → dropped
          makeGrant({ granted_at: '2026-09-28T12:00:00.000Z', granted_date: '2026-09-28', consumed_at: '2026-09-28T13:00:00.000Z' }), // consumed + recent → kept
          makeGrant({ granted_at: '2026-08-01T12:00:00.000Z', granted_date: '2026-08-01' }), // expired + old → dropped
          makeGrant({ granted_at: '2026-09-27T12:00:00.000Z', granted_date: '2026-09-27' }), // active (not expired) → kept
        ],
      };
      const pruned = pruneReviewsStore(store, msForIstDate('2026-09-28'));
      assert.equal(pruned.grants.length, 2);
      assert.ok(pruned.grants.some((g) => g.granted_date === '2026-09-28'));
      assert.ok(pruned.grants.some((g) => g.granted_date === '2026-09-27'));
    });
  });

  describe('lease rules', () => {
    const nowMs = Date.now();

    it('grants when no lease, when same pid, and when the lease is stale (>10 min)', async () => {
      await recordReview(dir, makeReview());
      // no lease → granted
      assert.equal(await acquireReviewLease(dir, '2026-09-28', 111, nowMs), true);
      // different pid, fresh lease → denied
      assert.equal(await acquireReviewLease(dir, '2026-09-28', 222, nowMs), false);
      // same pid → granted
      assert.equal(await acquireReviewLease(dir, '2026-09-28', 111, nowMs), true);
      // age the lease past 10 min → a different pid can take it
      await setReviewFields(dir, '2026-09-28', { lease: { pid: 111, at: new Date(nowMs - 11 * 60 * 1000).toISOString() } });
      assert.equal(await acquireReviewLease(dir, '2026-09-28', 222, nowMs), true);
    });

    it('release only works for the holding pid', async () => {
      await recordReview(dir, makeReview());
      await acquireReviewLease(dir, '2026-09-28', 111, nowMs);
      assert.equal(await releaseReviewLease(dir, '2026-09-28', 222), false);
      assert.equal(await releaseReviewLease(dir, '2026-09-28', 111), true);
      // released → a new pid can acquire
      assert.equal(await acquireReviewLease(dir, '2026-09-28', 333, nowMs), true);
    });
  });

  describe('subsystem grants', () => {
    it('addSubsystemGrant returns added / already-active', async () => {
      // addSubsystemGrant consults activeGrants(store, Date.now()) internally,
      // so the fixture's granted_date must be relative to now: a pinned date
      // expires after GRANT_EXPIRES_AFTER_NIGHTS and the second add stops
      // seeing it as active (this test silently began failing 2026-10-02
      // with its 2026-09-28 fixture for exactly that reason).
      const grant = makeGrant({ granted_at: new Date().toISOString(), granted_date: istToday() });
      assert.equal(await addSubsystemGrant(dir, grant), 'added');
      assert.equal(await addSubsystemGrant(dir, grant), 'already-active');
    });

    it('consumeSubsystemGrants stamps the active grant', async () => {
      await addSubsystemGrant(dir, makeGrant());
      const n = await consumeSubsystemGrants(dir, [{ family: 'sys-delivery-dlq-churn', by: 'code-fix', at: '2026-09-29T12:00:00.000Z' }]);
      assert.equal(n, 1);
      const read = await readReviewsStore(dir);
      const grant = read.store.grants.find((g) => g.family === 'sys-delivery-dlq-churn');
      assert.equal(grant?.consumed_at, '2026-09-29T12:00:00.000Z');
      assert.equal(grant?.consumed_by, 'code-fix');
      // consumed → no longer active
      assert.equal(activeGrants(read.store, msForIstDate('2026-09-29')).length, 0);
    });
  });
});
