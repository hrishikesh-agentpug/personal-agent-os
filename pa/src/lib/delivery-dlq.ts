/**
 * Delivery DLQ — `~/.pa/voice-inbox/delivery-dlq.jsonl` (telegram-optional
 * channel program, W3 WP-1, spec §1.6).
 *
 * The dead-letter store for plausibly-transient delivery failures
 * (`send-failed`, `card-failed`) — the pwa/telegram twin of the bot's
 * telegram-dlq.jsonl, but written by SHORT-LIVED skill processes AND
 * rewritten by the long-running bot/engine, so serialization is cross-process:
 * a proper-lockfile dir lock (`<file>.lock`) wraps every append and every
 * rewrite (route-queue-drain.ts's appendQueueLine pattern; the telegram-dlq's
 * in-process mutex does not cover multi-process writers).
 *
 * Semantics (frozen):
 *  - Entries are redacted at WRITE via redactSecrets (the persistence seam —
 *    replay sends the stored, i.e. redacted, text; double redaction is a safe
 *    no-op).
 *  - TTL-at-read: non-quarantined entries older than 24 h drop out of the
 *    loaded set AND out of the next rewrite (expired rows are simply not
 *    persisted — there is no `expired` stamp). Corrupt lines drop the same way.
 *  - Flush replays through `deliverOperatorOutput` with
 *    `destination.conversation` = the STORED key (the intent — a still-disabled
 *    channel re-demotes on replay; the key is never a bypass).
 *  - Consume-after-redeliver: a confirmed delivery (delivered:true incl.
 *    'duplicate-deliverable' — the 24h card guard is the idempotency net)
 *    removes the entry; any other outcome retries it with attempts+1.
 *  - attempts ≥ 5 ⇒ quarantined + ONE summary `notifyUser` page per flush keyed
 *    `pwa-dlq-quarantined` (id-free family key; the quarantined ref_ids ride the
 *    page body; the page itself carries a NEUTERED appendDlqFn so a failed page
 *    can never re-enter this store — BUGWAVE-RCAFIX B5); the alert path, never
 *    the delivery path.
 *  - Merge-under-lock: the flush re-locks and merges replay outcomes over a
 *    FRESH read, so a line appended mid-replay (another process or a nested
 *    delivery failure) survives the rewrite — never clobbered, never lost.
 *  - Empty remaining ⇒ the file is unlinked (the telegram-dlq convention).
 */

import lockfile from 'proper-lockfile';
import { randomBytes } from 'crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'path';
import { paHome } from '../paths.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';
import { safeLockOptions } from './safe-lock.js';
import { writeFileAtomic } from './atomic-write.js';
import type { deliverOperatorOutput } from './operator-output.js';

const MODULE = 'delivery-dlq';

export interface DeliveryDlqEntry {
  q_id?: string;              // minted d-<12hex> when absent
  ts: string;                 // ISO append time
  destination: string;        // the PRE-demotion resolved key — replay re-resolves
  subject: string;            // redacted at write (redactSecrets)
  body: string;               // redacted at write
  ref_id: string;             // the delivery's ref
  reason: string;             // transport failure class
  skill?: string;             // card --skill for replay ExampleBank
  attempts?: number;          // replay counter
  quarantined?: boolean;      // >=5 failed replays — manual-only thereafter
}

export const DELIVERY_DLQ_MAX_AGE_MS = 24 * 60 * 60 * 1000; // TTL-at-read
export const DELIVERY_DLQ_QUARANTINE_THRESHOLD = 5;        // attempts before quarantine
export const DELIVERY_DLQ_FILENAME = 'delivery-dlq.jsonl';

/** §1.6's frozen constants ({10,50,500} — stronger than route-queue's
 *  {5,50,500}) under safeLockOptions so a compromised lock logs instead of
 *  throwing from a timer context (the AI-096 crash class). */
const DELIVERY_DLQ_LOCK_OPTIONS = safeLockOptions('delivery-dlq', {
  stale: 5_000,
  retries: { retries: 10, minTimeout: 50, maxTimeout: 500 },
});

export function deliveryDlqPath(homeDir?: string): string {
  return join(homeDir ?? paHome(), 'voice-inbox', DELIVERY_DLQ_FILENAME);
}

export interface DeliveryDlqFileOpts {
  /** Test seam: PA_HOME override. */
  paHomeDir?: string;
  /** Test seam: full path override (wins over paHomeDir). */
  dlqPath?: string;
}

function resolvePath(opts?: DeliveryDlqFileOpts): string {
  return opts?.dlqPath ?? deliveryDlqPath(opts?.paHomeDir);
}

/** Create the file (and its directory) when absent — proper-lockfile needs an
 *  existing target to lock. The exclusive `wx` create never clobbers a racing
 *  writer's already-appended lines (route-queue-drain.ts verbatim). */
function ensureDlqFile(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  if (!existsSync(filePath)) {
    try {
      writeFileSync(filePath, '', { flag: 'wx' });
    } catch {
      /* EEXIST — a racing append created it; fine either way */
    }
  }
}

// ---------------------------------------------------------------------------
// Line classification — corrupt + expired rows drop everywhere the file is read
// ---------------------------------------------------------------------------

interface ParsedLine {
  raw: string;
  entry: DeliveryDlqEntry;
}

/** The minimal shape a line must carry to survive — a JSON object with the
 *  five required string fields. Anything else is corrupt. */
function isWellFormed(e: unknown): e is DeliveryDlqEntry {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.ts === 'string' && !isNaN(Date.parse(o.ts)) &&
    typeof o.destination === 'string' &&
    typeof o.subject === 'string' &&
    typeof o.body === 'string' &&
    typeof o.ref_id === 'string' &&
    typeof o.reason === 'string'
  );
}

/** Parse the file's lines into surviving entries. Corrupt lines and
 *  non-quarantined entries older than DELIVERY_DLQ_MAX_AGE_MS drop into
 *  `dropped` (they are also not persisted by the next rewrite). */
function parseLines(lines: string[], nowMs: number): { entries: ParsedLine[]; dropped: number } {
  const entries: ParsedLine[] = [];
  let dropped = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      dropped++;
      continue;
    }
    if (!isWellFormed(parsed)) {
      dropped++;
      continue;
    }
    // Quarantined entries persist for operator action (no TTL purge).
    if (parsed.quarantined !== true && nowMs - Date.parse(parsed.ts) > DELIVERY_DLQ_MAX_AGE_MS) {
      dropped++;
      continue;
    }
    entries.push({ raw: line, entry: parsed });
  }
  return { entries, dropped };
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/**
 * Append one failure entry under the file's dir-lockfile. `subject`/`body`
 * are redacted at this persistence seam. `q_id` mints `d-<12hex>` when the
 * caller left it absent. Throws when the lock cannot be taken — callers treat
 * a throw as "not queued" (the demux logs a warn and reports dlqQueued:false).
 */
export async function appendDeliveryDlq(
  entry: DeliveryDlqEntry,
  opts?: DeliveryDlqFileOpts,
): Promise<void> {
  const file = resolvePath(opts);
  ensureDlqFile(file);
  // Double redaction is a safe no-op — callers may pass already-redacted text.
  const stamped: DeliveryDlqEntry = {
    ...entry,
    q_id: entry.q_id ?? `d-${randomBytes(6).toString('hex')}`,
    subject: redactSecrets(entry.subject) as string,
    body: redactSecrets(entry.body) as string,
  };
  const line = JSON.stringify(stamped);
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(file, DELIVERY_DLQ_LOCK_OPTIONS);
  } catch (err) {
    log('warn', MODULE, `delivery-dlq append could not take the file lock: ${(err as Error).message}`, { file });
    throw err;
  }
  try {
    appendFileSync(file, line + '\n');
  } finally {
    try { await release(); } catch { /* lock already released/stolen */ }
  }
}

/**
 * TTL-at-read load: returns the surviving entries (corrupt and
 * non-quarantined-expired lines drop into `dropped`). A missing file reads
 * as empty — never throws.
 */
export async function loadDeliveryDlq(
  opts?: DeliveryDlqFileOpts & { nowFn?: () => number },
): Promise<{ entries: DeliveryDlqEntry[]; dropped: number }> {
  const file = resolvePath(opts);
  try {
    const raw = readFileSync(file, 'utf8');
    const { entries, dropped } = parseLines(raw.split('\n'), (opts?.nowFn ?? Date.now)());
    return { entries: entries.map((l) => l.entry), dropped };
  } catch {
    return { entries: [], dropped: 0 };
  }
}

/**
 * Rewrite the file with exactly `entries` (tmp+rename via writeFileAtomic —
 * the Windows EPERM-retry rename), under the same dir-lockfile the append
 * takes. An empty set UNLINKS the file (telegram-dlq convention — no empty
 * queue file left behind).
 */
export async function writeDeliveryDlq(
  entries: DeliveryDlqEntry[],
  opts?: DeliveryDlqFileOpts,
): Promise<void> {
  const file = resolvePath(opts);
  ensureDlqFile(file);
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(file, DELIVERY_DLQ_LOCK_OPTIONS);
  } catch (err) {
    log('warn', MODULE, `delivery-dlq rewrite could not take the file lock: ${(err as Error).message}`, { file });
    throw err;
  }
  try {
    if (entries.length === 0) {
      try {
        unlinkSync(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      return;
    }
    const data = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    await writeFileAtomic(file, data);
  } finally {
    try { await release(); } catch { /* lock already released/stolen */ }
  }
}

// ---------------------------------------------------------------------------
// Flush — replay through the demux, merge outcomes under a fresh lock
// ---------------------------------------------------------------------------

export interface FlushDeliveryDlqOpts extends DeliveryDlqFileOpts {
  /** Replay seam — default lazy-imports deliverOperatorOutput (lazy so this
   *  module never creates a static import cycle with operator-output.ts,
   *  which imports appendDeliveryDlq from here). */
  deliverFn?: typeof deliverOperatorOutput;
  /** Quarantine page seam — default lazy-imports notifyUser (the alert path,
   *  never the delivery path). The opts bag mirrors the notifyUser fields the
   *  summary page passes; `delivery.appendDlqFn` is the demux's own DLQ-append
   *  seam, neutered by this module so a failed page cannot append a fresh
   *  entry (BUGWAVE-RCAFIX B5). */
  notifyFn?: (subject: string, body: string, opts?: {
    dedupKey?: string;
    dedupInstance?: string;
    severity?: 'info' | 'warn' | 'error';
    delivery?: { appendDlqFn?: (entry: DeliveryDlqEntry) => Promise<void> };
  }) => Promise<unknown>;
  nowFn?: () => number;
}

export interface FlushDeliveryDlqResult {
  /** Entries confirmed delivered this pass (consumed). */
  delivered: number;
  /** Entries retried (attempts incremented, still queued). */
  retried: number;
  /** Entries newly quarantined this pass. */
  quarantined: number;
  /** Corrupt/expired lines dropped this pass. */
  dropped: number;
  /** Entries left in the file after the rewrite (retried + quarantined + appended-mid-flush). */
  remaining: number;
}

type ReplayOutcome =
  | { kind: 'consumed' }
  | { kind: 'keep' }                       // quarantined entry — never retried
  | { kind: 'retry'; entry: DeliveryDlqEntry }
  | { kind: 'quarantine'; entry: DeliveryDlqEntry };

/**
 * One flush pass: single-flush sentinel lock → read under the file lock →
 * replay unlocked → merge under the file lock.
 *
 * Two locks, two jobs:
 *  - `<file>.flush` (sentinel): held across the WHOLE pass so two racing
 *    flushes can never replay the same entry — a double telegram replay sends
 *    the alert twice, the exact class this store exists to prevent (the
 *    telegram-dlq's in-process mutex serializes flushes the same way). A
 *    sibling pass fails the sentinel's zero-retry lock and bails as a no-op.
 *  - `<file>.lock` (data): held only for the read and the merge, so a slow
 *    replay never blocks a skill's failure-append — and the merge applies
 *    outcomes to a FRESH read, so a line appended mid-replay has no outcome
 *    and is kept verbatim (never clobbered, never lost).
 *
 * The merge pass owns the `dropped` count: it re-classifies every line it
 * finds (corrupt/expired drop out of the rewrite), so phase-1 reads are
 * advisory only.
 */
export async function flushDeliveryDlq(opts?: FlushDeliveryDlqOpts): Promise<FlushDeliveryDlqResult> {
  const file = resolvePath(opts);
  const nowFn = opts?.nowFn ?? Date.now;
  const zero: FlushDeliveryDlqResult = { delivered: 0, retried: 0, quarantined: 0, dropped: 0, remaining: 0 };
  if (!existsSync(file)) return zero;

  const home = opts?.paHomeDir ?? paHome();
  const deliver = opts?.deliverFn ?? (await import('./operator-output.js')).deliverOperatorOutput;
  const page = opts?.notifyFn ?? (await import('./notify.js')).notifyUser;

  // --- Sentinel: only one flush at a time, cross-process ---
  const sentinel = `${file}.flush`;
  ensureDlqFile(sentinel);
  let flushRelease: () => Promise<void>;
  try {
    flushRelease = await lockfile.lock(sentinel, safeLockOptions('delivery-dlq-flush', {
      stale: 5_000,
      retries: { retries: 0, minTimeout: 1, maxTimeout: 1 },
    }));
  } catch {
    return zero; // a sibling flush owns this pass — bail, never throw
  }

  try {
    // --- Phase 1: read + classify under the data lock ---
    let tracked: ParsedLine[] = [];
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(file, DELIVERY_DLQ_LOCK_OPTIONS);
    } catch (err) {
      log('warn', MODULE, `delivery-dlq flush could not take the file lock: ${(err as Error).message}`, { file });
      return zero; // writer holds it this instant — a no-op tick, never a throw
    }
    try {
      let raw = '';
      try {
        raw = readFileSync(file, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      tracked = parseLines(raw.split('\n'), nowFn()).entries;
    } finally {
      try { await release(); } catch { /* stolen */ }
    }
    if (tracked.length === 0) {
      // Nothing to replay — but a file holding only junk lines still gets the
      // merge pass below so corrupt rows are purged out of the rewrite.
      let hasContent = false;
      try {
        hasContent = readFileSync(file, 'utf8').trim().length > 0;
      } catch { /* raced unlink — nothing to do */ }
      if (!hasContent) return zero;
    }

    // --- Phase 2: replay (unlocked) ---
    const outcomes = new Map<ParsedLine, ReplayOutcome>();
    let delivered = 0;
    let retried = 0;
    let quarantined = 0;
    const newlyQuarantined: DeliveryDlqEntry[] = [];

    for (const item of tracked) {
      const e = item.entry;
      if (e.quarantined) {
        outcomes.set(item, { kind: 'keep' });
        continue;
      }
      let ok = false;
      try {
        const result = await deliver({
          subject: e.subject,
          body: e.body,
          destination: { conversation: e.destination }, // the intent — replay re-resolves
          opts: {
            ...(e.skill !== undefined ? { skillName: e.skill } : {}),
            paHomeDir: home,
            // Storm fix (2026-09-28 incident): this flush loop is ITSELF the
            // DLQ's retry/quarantine authority for this entry (the outcomes
            // map below + the merge pass). deliverOperatorOutput's own
            // default appendDlqFn would independently re-append a BRAND NEW
            // entry (fresh q_id/ref_id) on every failed replay, on top of
            // this loop's own retry bookkeeping — every retry attempt then
            // mints one more entry that itself needs retrying, unbounded
            // (observed: one stale 'attention-card' notification amplified
            // to 12k+ delivery-dlq.jsonl lines in ~4h). No-op it here: a
            // failed replay is recorded ONLY via this function's own
            // outcomes/merge (retry with attempts+1, or quarantine at the
            // threshold), never via a second, independent append.
            appendDlqFn: async () => {},
          },
        });
        ok = result.delivered === true;
      } catch {
        ok = false; // deliverOperatorOutput never throws; a defect = a failed replay
      }
      if (ok) {
        outcomes.set(item, { kind: 'consumed' });
        delivered++;
        continue;
      }
      const attempts = (e.attempts ?? 0) + 1;
      if (attempts >= DELIVERY_DLQ_QUARANTINE_THRESHOLD) {
        const q: DeliveryDlqEntry = { ...e, attempts, quarantined: true };
        outcomes.set(item, { kind: 'quarantine', entry: q });
        quarantined++;
        newlyQuarantined.push(q);
        continue;
      }
      outcomes.set(item, { kind: 'retry', entry: { ...e, attempts } });
      retried++;
    }

    // BUGWAVE-RCAFIX B5 (RCA-detectors.md §4 layer 2): the quarantine alert
    // rides the SAME delivery path this DLQ stores failures for. When the
    // channel is down, the page fails, deliverOperatorOutput's default
    // appendDlqFn lands a FRESH entry for the failed page, and that entry
    // quarantines in turn — the self-sustaining loop that amplified one
    // 46 h transport outage into 16,354 descendant rows (2026-09-28→30).
    // Two shutters, both load-bearing:
    //  1. The page carries a NEUTERED appendDlqFn (the same discipline as the
    //     replay's deliver() call above) so a failed page can never re-enter
    //     the store it reports on.
    //  2. ONE summary page per flush, family-keyed — never one page per
    //     entry — so N quarantines in a storm cost one alert, further bounded
    //     by the family dedup (unchanged-body escalation) and daily breaker.
    if (newlyQuarantined.length > 0) {
      const shown = newlyQuarantined.slice(0, 10);
      const more = newlyQuarantined.length - shown.length;
      const refList = shown.map((e) => e.ref_id).join(', ') + (more > 0 ? ` (+${more} more)` : '');
      try {
        await page(
          `${newlyQuarantined.length} Delivery DLQ entries quarantined after ${DELIVERY_DLQ_QUARANTINE_THRESHOLD} failed attempts`,
          `Refs: ${refList}\nInspect ~/.pa/voice-inbox/delivery-dlq.jsonl. These entries will not be retried.`,
          {
            dedupKey: 'pwa-dlq-quarantined',
            severity: 'warn',
            delivery: { appendDlqFn: async () => {} },
          },
        );
      } catch (err) {
        log('error', MODULE, 'quarantine page failed', { error: (err as Error).message, count: newlyQuarantined.length });
      }
    }

    // --- Phase 3: merge outcomes over a FRESH read, under the lock ---
    const byQid = new Map<string, ReplayOutcome>();
    const byRaw = new Map<string, ReplayOutcome[]>();
    for (const [item, outcome] of outcomes) {
      if (item.entry.q_id) {
        byQid.set(item.entry.q_id, outcome);
      } else {
        const list = byRaw.get(item.raw) ?? [];
        list.push(outcome);
        byRaw.set(item.raw, list);
      }
    }

    let remaining = 0;
    let dropped = 0; // owned by the merge: it re-classifies every line it finds
    try {
      release = await lockfile.lock(file, DELIVERY_DLQ_LOCK_OPTIONS);
    } catch (err) {
      // The merge could not be written — entries replay again next pass (the
      // accepted re-delivery window; consume-after-redeliver + the card guard
      // make a second attempt benign).
      log('warn', MODULE, `delivery-dlq flush merge could not take the file lock: ${(err as Error).message}`, { file });
      return { delivered, retried, quarantined, dropped: 0, remaining: -1 };
    }
    try {
      let fresh: string[] = [];
      try {
        fresh = readFileSync(file, 'utf8').split('\n');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        // The file vanished mid-pass (a sibling consumed+unlinked before the
        // sentinel landed, or an operator cleared it) — nothing to merge.
        return { delivered, retried, quarantined, dropped: 0, remaining: 0 };
      }
      const merged: string[] = [];
      for (const rawLine of fresh) {
        const line = rawLine.trim();
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          dropped++; // corrupt — drops out of the rewrite
          continue;
        }
        // Outcome lookup: q_id first, raw-text queue for entries that lacked one.
        let outcome: ReplayOutcome | undefined;
        if (isWellFormed(parsed) && parsed.q_id && byQid.has(parsed.q_id)) {
          outcome = byQid.get(parsed.q_id);
          byQid.delete(parsed.q_id);
        } else {
          const list = byRaw.get(line);
          if (list && list.length > 0) outcome = list.shift();
        }
        if (outcome?.kind === 'consumed') continue;
        if (outcome?.kind === 'retry' || outcome?.kind === 'quarantine') {
          merged.push(JSON.stringify(outcome.entry));
          remaining++;
          continue;
        }
        if (outcome?.kind === 'keep') {
          merged.push(line);
          remaining++;
          continue;
        }
        // No outcome — either a line appended mid-replay (keep verbatim) or a
        // tracked line we never reached. New lines still ride the same
        // well-formed/expired filter so a corrupt append doesn't persist.
        if (!isWellFormed(parsed)) {
          dropped++;
          continue;
        }
        if (parsed.quarantined !== true && nowFn() - Date.parse(parsed.ts) > DELIVERY_DLQ_MAX_AGE_MS) {
          dropped++;
          continue;
        }
        merged.push(line);
        remaining++;
      }
      if (merged.length === 0) {
        try {
          unlinkSync(file);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      } else {
        await writeFileAtomic(file, merged.join('\n') + '\n');
      }
    } finally {
      try { await release(); } catch { /* stolen */ }
    }

    return { delivered, retried, quarantined, dropped, remaining };
  } finally {
    try { await flushRelease(); } catch { /* stolen */ }
  }
}
