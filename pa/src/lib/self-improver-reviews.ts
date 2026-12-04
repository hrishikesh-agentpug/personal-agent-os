/**
 * self-improver-reviews — the versioned per-night review index + one-shot
 * subsystem grants store (2026-09-28 approval wave).
 *
 * File: `<paHome>/self-improver-reviews.json`, snake_case,
 * `{ version: 1, reviews: Record<istDate, ReviewRecord>, grants: SubsystemGrant[] }`.
 *
 * The store has exactly ONE writer — {@link mutateReviewsStore} — so every
 * read-modify-write is serialized by a proper-lockfile on the store file
 * (compromised → reject, one retry after 1 s, the reservations.ts:290-373
 * pattern) behind a bounded in-process queue. A corrupt file is NEVER
 * overwritten: the mutate throws {@link ReviewsStoreCorruptError} before any
 * write, and {@link quarantineCorruptReviewsStore} renames it aside (bytes
 * preserved) so the review index survives for forensics.
 *
 * The module takes the paHome path (`ph`) explicitly rather than reading
 * PA_HOME, so tests can point it at a temp dir without touching process env.
 */

import { readFile } from 'fs/promises';
import { join } from 'path';
import fs from 'fs-extra';
import lockfile from 'proper-lockfile';
import { writeJsonAtomic } from './atomic-write.js';
import { safeLockOptions } from './safe-lock.js';
import { withBoundedQueue } from './stall.js';
import { toIST } from '../ist.js';
import type { DecisionVia, ReviewItemKind } from './self-improver-review-text.js';

export const REVIEWS_STORE_FILE = 'self-improver-reviews.json';
export const REVIEWS_STORE_VERSION = 1;
/** A 'Fix tonight' grant stays active for 3 local nights after the grant date. */
export const GRANT_EXPIRES_AFTER_NIGHTS = 3;
/** A review lease held longer than this is reclaimable (crash recovery). */
export const REVIEW_LEASE_TTL_MS = 10 * 60 * 1000;
/** Reviews/grants older than this are pruned by pruneReviewsStore. */
export const PRUNE_AFTER_DAYS = 30;
const COMPROMISE_RETRY_DELAY_MS = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export interface ReviewItem {
  step: number;
  kind: ReviewItemKind;
  key: string;
  label: string;
  code_target?: string | null;
}

export interface ReviewDecision {
  step: number;
  choice: string;
  outcome: import('./self-improver-review-text.js').DecisionStatus | 'later';
  text: string;
  at: string;
}

export type ReviewStatus = 'pending' | 'applying' | 'closed' | 'cancelled' | 'withdrawn';

export type ReviewCloseNote =
  | 'applied'
  | 'request-cancelled'
  | 'request-expired'
  | 'withdrawn'
  | 'unreadable-answer'
  | 'request-missing'
  | 'tenant-mismatch'
  | 'task-moved';

export interface ReviewRecord {
  date: string;           // local date 'YYYY-MM-DD'
  tenant_id: string;
  conversation_id: string;
  task_id: string;
  request_id: string;
  title: string;
  opened_at: string;      // ISO
  status: ReviewStatus;
  items: ReviewItem[];
  carried: number;
  decisions: ReviewDecision[];
  lease?: { pid: number; at: string } | null;
  closed_at?: string;
  close_note?: ReviewCloseNote;
}

export interface SubsystemGrant {
  family: string;
  code_target_at_grant: string | null;
  granted_at: string;     // ISO
  granted_date: string;   // local date 'YYYY-MM-DD'
  expires_after_nights: 3;
  decided_via: DecisionVia;
  decision_ref: string | null;
  consumed_at?: string;
  consumed_by?: string;
}

export interface ReviewsStore {
  version: 1;
  reviews: Record<string, ReviewRecord>;
  grants: SubsystemGrant[];
}

/** The string fields a review must carry — a review missing any of them is
 *  corrupt (a torn write), not an old-version record. */
const REVIEW_STRING_FIELDS = [
  'date', 'tenant_id', 'conversation_id', 'task_id', 'request_id', 'title', 'opened_at', 'status',
] as const;

export class ReviewsStoreCorruptError extends Error {
  constructor(public readonly path: string) {
    super(`reviews store is corrupt: ${path}`);
    this.name = 'ReviewsStoreCorruptError';
  }
}

// ---------------------------------------------------------------------------
// Paths + empty store
// ---------------------------------------------------------------------------

export function reviewsPath(ph: string): string {
  return join(ph, REVIEWS_STORE_FILE);
}

function emptyStore(): ReviewsStore {
  return { version: REVIEWS_STORE_VERSION, reviews: {}, grants: [] };
}

// ---------------------------------------------------------------------------
// Local date helpers (mirror the shared convention in backlog-archive.ts /
// systemic-state.ts — kept local so this module has no surprising deps)
// ---------------------------------------------------------------------------

function istDateOf(nowMs: number): string {
  const ist = toIST(new Date(nowMs));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
}

function istDatePlusDays(istDate: string, days: number): string {
  const [y, m, d] = istDate.split('-').map(Number);
  const ms = Date.UTC(y, m - 1, d) + days * DAY_MS;
  const dt = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

// ---------------------------------------------------------------------------
// Read (never throws)
// ---------------------------------------------------------------------------

export interface ReviewsStoreRead {
  store: ReviewsStore;
  corrupt: boolean;
}

/**
 * Read the store. Never throws: a missing file is an empty store with
 * corrupt:false; bad JSON, version≠1, non-object reviews, non-array grants,
 * or a review missing a string field is corrupt:true (the caller decides
 * whether to quarantine — the read itself must not destroy evidence).
 */
export async function readReviewsStore(ph: string): Promise<ReviewsStoreRead> {
  const path = reviewsPath(ph);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return { store: emptyStore(), corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { store: emptyStore(), corrupt: true };
    }
    if (parsed.version !== REVIEWS_STORE_VERSION) return { store: emptyStore(), corrupt: true };
    if (!parsed.reviews || typeof parsed.reviews !== 'object' || Array.isArray(parsed.reviews)) {
      return { store: emptyStore(), corrupt: true };
    }
    if (!Array.isArray(parsed.grants)) return { store: emptyStore(), corrupt: true };
    for (const review of Object.values(parsed.reviews) as Record<string, unknown>[]) {
      if (!review || typeof review !== 'object' || Array.isArray(review)) {
        return { store: emptyStore(), corrupt: true };
      }
      for (const field of REVIEW_STRING_FIELDS) {
        if (typeof review[field] !== 'string') return { store: emptyStore(), corrupt: true };
      }
    }
    return { store: parsed as ReviewsStore, corrupt: false };
  } catch {
    return { store: emptyStore(), corrupt: true };
  }
}

// ---------------------------------------------------------------------------
// Quarantine (rename a corrupt file aside, bytes preserved)
// ---------------------------------------------------------------------------

/**
 * Rename the store file to `self-improver-reviews.json.corrupt-<nowMs>` under
 * the lock, preserving its bytes for forensics. Returns the quarantine path,
 * or null when there is no file to quarantine.
 */
export async function quarantineCorruptReviewsStore(ph: string, nowMs: number): Promise<string | null> {
  const path = reviewsPath(ph);
  const dest = `${path}.corrupt-${nowMs}`;
  return withBoundedQueue(`self-improver-reviews:${path}`, async () => {
    if (!(await fs.pathExists(path))) return null;
    await fs.rename(path, dest);
    return dest;
  }, { store: 'self-improver-reviews', target: REVIEWS_STORE_FILE });
}

// ---------------------------------------------------------------------------
// The one writer
// ---------------------------------------------------------------------------

type TaggedErr = Error & { compromised?: boolean };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The sole writer: ensure the file exists (wx, empty v1 doc), take the
 * proper-lockfile (compromised → reject, one retry after 1 s), fresh-read,
 * throw ReviewsStoreCorruptError WITHOUT writing when corrupt, run `fn`
 * (which mutates the store in place), then writeJsonAtomic. Returns fn's
 * result.
 */
export async function mutateReviewsStore<T>(ph: string, fn: (store: ReviewsStore) => T): Promise<T> {
  const path = reviewsPath(ph);
  const run = async (): Promise<T> => {
    await ensureFile(path);
    const attempt = (): Promise<T> =>
      new Promise<T>((resolveAttempt, rejectAttempt) => {
        const opts = safeLockOptions(
          'self-improver-reviews',
          {
            retries: 5,
            onCompromised: (err: Error) => {
              // Route the compromise to THIS attempt's rejection. Never throw
              // from here — timer context (safe-lock.ts, AI-096).
              (err as TaggedErr).compromised = true;
              rejectAttempt(err);
            },
          },
          { compromisedPolicy: 'fail' },
        );
        lockfile
          .lock(path, opts)
          .then(async (release) => {
            try {
              const read = await readReviewsStore(ph);
              if (read.corrupt) throw new ReviewsStoreCorruptError(path);
              const result = fn(read.store);
              await writeJsonAtomic(path, read.store, { spaces: 2 });
              return result;
            } finally {
              // Cleanup only: the store write above has already committed (or
              // the section already failed), so a failing unlock must not turn
              // a settled outcome into a rejection.
              try {
                await release();
              } catch {
                /* cleanup-only */
              }
            }
          })
          .then(resolveAttempt, rejectAttempt);
      });

    try {
      return await attempt();
    } catch (err) {
      if ((err as TaggedErr)?.compromised !== true) throw err;
      // Compromised lock: settle briefly, then retry ONCE against a fresh read.
      await sleep(COMPROMISE_RETRY_DELAY_MS);
      return await attempt();
    }
  };

  return withBoundedQueue(`self-improver-reviews:${path}`, run, { store: 'self-improver-reviews', target: REVIEWS_STORE_FILE });
}

async function ensureFile(path: string): Promise<void> {
  let exists = await fs.pathExists(path);
  if (exists) {
    try {
      const stats = await fs.stat(path);
      if (stats.size === 0) exists = false;
    } catch {
      exists = false;
    }
  }
  if (!exists) {
    await fs.ensureDir(path.replace(/[\\/][^\\/]+$/, ''));
    try {
      await fs.writeJson(path, emptyStore(), { flag: 'wx' });
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Active grants: unconsumed AND still within the 3-night window
 * (istDateOf(nowMs) <= granted_date + 3 days).
 */
export function activeGrants(store: ReviewsStore, nowMs: number): SubsystemGrant[] {
  const today = istDateOf(nowMs);
  return store.grants.filter(
    (g) => !g.consumed_at && today <= istDatePlusDays(g.granted_date, GRANT_EXPIRES_AFTER_NIGHTS),
  );
}

/**
 * Drop reviews dated before istDateOf(nowMs − 30 d) whose status is terminal
 * (not pending/applying), and grants that are consumed or expired whose
 * granted_at is older than 30 d. Returns a new store; the input is not
 * mutated.
 */
export function pruneReviewsStore(store: ReviewsStore, nowMs: number): ReviewsStore {
  const cutoffDate = istDatePlusDays(istDateOf(nowMs), -PRUNE_AFTER_DAYS);
  const cutoffMs = nowMs - PRUNE_AFTER_DAYS * DAY_MS;
  const today = istDateOf(nowMs);
  const reviews: Record<string, ReviewRecord> = {};
  for (const [date, review] of Object.entries(store.reviews)) {
    const old = date < cutoffDate;
    const terminal = review.status !== 'pending' && review.status !== 'applying';
    if (old && terminal) continue;
    reviews[date] = review;
  }
  const grants = store.grants.filter((g) => {
    const expired = istDatePlusDays(g.granted_date, GRANT_EXPIRES_AFTER_NIGHTS) < today;
    const done = Boolean(g.consumed_at) || expired;
    if (!done) return true;
    const grantedMs = new Date(g.granted_at).getTime();
    return grantedMs >= cutoffMs;
  });
  return { ...store, reviews, grants };
}

// ---------------------------------------------------------------------------
// Convenience writers
// ---------------------------------------------------------------------------

/** Record tonight's review. Returns false when the date key already exists. */
export async function recordReview(ph: string, record: ReviewRecord): Promise<boolean> {
  return mutateReviewsStore(ph, (store) => {
    if (store.reviews[record.date]) return false;
    store.reviews[record.date] = record;
    return true;
  });
}

/** Merge fields into an existing review. Returns false when it doesn't exist. */
export async function setReviewFields(ph: string, date: string, fields: Partial<ReviewRecord>): Promise<boolean> {
  return mutateReviewsStore(ph, (store) => {
    const review = store.reviews[date];
    if (!review) return false;
    Object.assign(review, fields);
    return true;
  });
}

/** Append a decision to a review. No-op (false) when the step already has one. */
export async function appendReviewDecision(ph: string, date: string, decision: ReviewDecision): Promise<boolean> {
  return mutateReviewsStore(ph, (store) => {
    const review = store.reviews[date];
    if (!review) return false;
    if (review.decisions.some((d) => d.step === decision.step)) return false;
    review.decisions.push(decision);
    return true;
  });
}

/**
 * Acquire the review lease: granted when there is no lease, the lease is held
 * by the same pid, or the lease is older than 10 min (a crashed holder).
 */
export async function acquireReviewLease(ph: string, date: string, pid: number, nowMs: number): Promise<boolean> {
  return mutateReviewsStore(ph, (store) => {
    const review = store.reviews[date];
    if (!review) return false;
    const lease = review.lease;
    if (!lease || lease.pid === pid || new Date(lease.at).getTime() < nowMs - REVIEW_LEASE_TTL_MS) {
      review.lease = { pid, at: new Date(nowMs).toISOString() };
      return true;
    }
    return false;
  });
}

/** Release the lease (only the holding pid may release). */
export async function releaseReviewLease(ph: string, date: string, pid: number): Promise<boolean> {
  return mutateReviewsStore(ph, (store) => {
    const review = store.reviews[date];
    if (!review || !review.lease || review.lease.pid !== pid) return false;
    review.lease = null;
    return true;
  });
}

/**
 * Add a subsystem grant. Returns 'added', or 'already-active' when an active
 * grant for the family already exists.
 */
export async function addSubsystemGrant(ph: string, grant: SubsystemGrant): Promise<'added' | 'already-active'> {
  return mutateReviewsStore(ph, (store) => {
    const nowActive = activeGrants(store, Date.now());
    if (nowActive.some((g) => g.family === grant.family)) return 'already-active';
    store.grants.push(grant);
    return 'added';
  });
}

/** Consume the active grants for the given families (by + at stamp the
 *  consumption). Returns the number consumed. */
export async function consumeSubsystemGrants(
  ph: string,
  consumptions: { family: string; by: string; at: string }[],
): Promise<number> {
  return mutateReviewsStore(ph, (store) => {
    let consumed = 0;
    for (const c of consumptions) {
      const grant = store.grants.find((g) => g.family === c.family && !g.consumed_at);
      if (grant) {
        grant.consumed_at = c.at;
        grant.consumed_by = c.by;
        consumed++;
      }
    }
    return consumed;
  });
}
