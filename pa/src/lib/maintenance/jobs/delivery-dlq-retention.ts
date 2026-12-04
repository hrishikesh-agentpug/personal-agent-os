/**
 * delivery-dlq-retention — aged-quarantined archive pass for the delivery DLQ
 * (B5 RCA follow-up, 2026-10-29).
 *
 * The 2026-09-28..30 incident left ~17,994 quarantined send-failed entries
 * (>=5 failed replays, attempts>=5) sitting in ~/.pa/voice-inbox/delivery-dlq.jsonl
 * forever: quarantined entries have NO TTL expiry of their own — the retry
 * ladder's 24h TTL-at-read (`DELIVERY_DLQ_MAX_AGE_MS`) only drops NON-quarantined
 * lines (delivery-dlq.ts §"Semantics (frozen)" line: `quarantined !== true`).
 *
 * This job ARCHIVES (never deletes) quarantined entries whose `ts` is older than
 * 30 days to ~/.pa/archive/delivery-dlq-<YYYY-MM>.jsonl, grouped by the entry's
 * own month, then atomically rewrites the live file with the survivors.
 *
 * Invariants:
 *  - Non-quarantined entries are NEVER touched — the retry ladder owns them.
 *  - Malformed lines survive verbatim — fail closed.
 *  - Archived entries are permanent: the `delivery-dlq-<YYYY-MM>.jsonl` suffix
 *    is OUTSIDE every `PRUNABLE_ARCHIVE_SUFFIXES` allowlist, so archive-prune
 *    never touches them.
 *  - The live file is rewritten atomically (tmp+rename via writeFileAtomic).
 *  - A proper-lockfile dir-lock on the live file coordinates with the flush path
 *    (flushDeliveryDlq / appendDeliveryDlq) so a concurrent append is not
 *    clobbered by our atomic rewrite.
 */
import { readFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'path';
import lockfile from 'proper-lockfile';
import { paHome } from '../../../paths.js';
import { safeLockOptions } from '../../safe-lock.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { deliveryDlqPath, type DeliveryDlqEntry } from '../../delivery-dlq.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Quarantined entries older than this are archived (never deleted). */
export const DELIVERY_DLQ_ARCHIVE_AGE_MS = 30 * DAY_MS;

const LOCK_OPTIONS = safeLockOptions('dlq-retention', {
  stale: 10_000,
  retries: { retries: 10, minTimeout: 50, maxTimeout: 500 },
});

/** ~/.pa/archive — the permanent archive root (archive-files.ts §"Permanent Archive").
 *  Exported for tests. */
export function dlqArchiveDir(): string {
  return join(paHome(), 'archive');
}

function monthStamp(ts: string): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/** Mirror of delivery-dlq.ts's isWellFormed — a line must be a JSON object with
 *  the five required string fields. Kept local (never exported from
 *  delivery-dlq.ts) so the archive job is self-contained. The semantics are
 *  frozen (delivery-dlq.ts §"Semantics (frozen)"). */
function isDlqEntry(obj: unknown): obj is DeliveryDlqEntry {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const o = obj as Record<string, unknown>;
  return (
    typeof o.ts === 'string' && !isNaN(Date.parse(o.ts)) &&
    typeof o.destination === 'string' &&
    typeof o.subject === 'string' &&
    typeof o.body === 'string' &&
    typeof o.ref_id === 'string' &&
    typeof o.reason === 'string'
  );
}

/**
 * Read the delivery DLQ, move quarantined entries older than `archiveAgeMs` into
 * ~/.pa/archive/delivery-dlq-<YYYY-MM>.jsonl (grouped by entry ts month), and
 * atomically rewrite the live file with the survivors. Line classification:
 *   - Malformed JSON / not a well-formed entry -> kept verbatim (never touched)
 *   - Well-formed, quarantined !== true        -> kept (retry-ladder owns it)
 *   - Well-formed, quarantined === true, ts recent -> kept
 *   - Well-formed, quarantined === true, ts aged   -> archived to <YYYY-MM>.jsonl
 */
export async function archiveQuarantinedDlqEntries(opts: {
  now: number;
  archiveAgeMs?: number;
  dlqPath?: string;
}): Promise<{ archived: number; kept: number; malformed: number }> {
  const file = opts.dlqPath ?? deliveryDlqPath();
  const archiveAge = opts.archiveAgeMs ?? DELIVERY_DLQ_ARCHIVE_AGE_MS;
  const cutoffMs = opts.now - archiveAge;

  if (!existsSync(file)) {
    return { archived: 0, kept: 0, malformed: 0 };
  }

  mkdirSync(dirname(file), { recursive: true });

  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(file, LOCK_OPTIONS);
  } catch {
    return { archived: 0, kept: 0, malformed: 0 };
  }

  try {
    const raw = readFileSync(file, 'utf8');
    const lines = raw.split('\n');
    const keptLines: string[] = [];
    const archivedByMonth = new Map<string, string[]>();
    let archived = 0;
    let malformed = 0;

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === '') continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        keptLines.push(trimmed);
        malformed++;
        continue;
      }

      if (!isDlqEntry(parsed)) {
        keptLines.push(trimmed);
        malformed++;
        continue;
      }

      // Non-quarantined entries are NEVER touched (retry ladder owns them).
      if (parsed.quarantined !== true) {
        keptLines.push(trimmed);
        continue;
      }

      const entryTs = Date.parse(parsed.ts);
      if (entryTs < cutoffMs) {
        const month = monthStamp(parsed.ts);
        const arr = archivedByMonth.get(month) ?? [];
        arr.push(trimmed);
        archivedByMonth.set(month, arr);
        archived++;
      } else {
        keptLines.push(trimmed);
      }
    }

    if (archived === 0) {
      return { archived: 0, kept: keptLines.length, malformed };
    }

    // Append archived entries to month-grouped archive files.
    const archDir = dlqArchiveDir();
    mkdirSync(archDir, { recursive: true });

    for (const [month, entries] of archivedByMonth) {
      const archiveFile = join(archDir, `delivery-dlq-${month}.jsonl`);
      appendFileSync(archiveFile, entries.join('\n') + '\n', 'utf8');
    }

    // Atomically rewrite the live file with the survivors.
    await writeFileAtomic(file, keptLines.length > 0 ? keptLines.join('\n') + '\n' : '');

    return { archived, kept: keptLines.length, malformed };
  } finally {
    try { await release(); } catch { /* stolen */ }
  }
}

export const deliveryDlqRetentionJob: MaintenanceJob = {
  name: 'delivery-dlq-retention',
  host: 'pa',
  everyMs: DAY_MS,
  description:
    'Daily: archive quarantined delivery-DLQ entries older than 30 days from ' +
    '~/.pa/voice-inbox/delivery-dlq.jsonl to ~/.pa/archive/delivery-dlq-<YYYY-MM>.jsonl, ' +
    'rewriting the live file atomically. Non-quarantined entries and malformed ' +
    'lines are never moved.',
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: () => deliveryDlqPath(),
      match: /^delivery-dlq\.jsonl$/,
      maxAgeMs: DELIVERY_DLQ_ARCHIVE_AGE_MS,
      action: 'archive',
      ownership: 'pa-owned',
      evidence:
        "PA's own delivery DLQ (~/.pa/voice-inbox/delivery-dlq.jsonl), written by " +
        'the bot flush path and the pa-host voice-inbox-fallback job (W3 channel ' +
        'wave, spec §1.6 of delivery-dlq.ts). Quarantined entries (>=5 failed ' +
        'replays, attempts>=5) older than 30 days have no TTL expiry of their own ' +
        'and accumulate indefinitely — observed 17,994 quarantined rows from the ' +
        '2026-09-28..30 incident sitting in the file forever. This job archives ' +
        '(never deletes) them to the permanent archive dir, grouped by entry ts ' +
        'month. Non-quarantined entries are owned by the retry ladder and are ' +
        'NEVER touched; malformed lines survive verbatim. Dated evidence: ' +
        '2026-09-28..30 incident backlog, filed 2026-10-29.',
      note:
        'Selection is PER-LINE, gated on the quarantined flag AND a 30-day ts age: ' +
        'only entries with quarantined===true and an entry ts older than 30 days ' +
        'are archived. Non-quarantined entries (quarantined absent or false) never ' +
        'move, even when aged — the flag check is the safety gate. The file-level ' +
        'dry-run preview (by mtime) therefore understates what is moved. The live ' +
        'file is rewritten atomically (tmp+rename via writeFileAtomic); archived ' +
        'entries are appended to ~/.pa/archive/delivery-dlq-<YYYY-MM>.jsonl and are ' +
        'permanent (excluded from archive-prune by suffix allowlist). A ' +
        'flag-mismatch (quarantined !== true) is the can-fail gate: zero movement ' +
        'for those entries, full stop.',
    },
  ],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    const r = await archiveQuarantinedDlqEntries({ now: ctx.now });
    return { touched: r.archived, detail: { ...r } };
  },
};
