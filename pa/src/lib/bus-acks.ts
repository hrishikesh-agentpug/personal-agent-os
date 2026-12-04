/**
 * The ONE ack ledger (SPEC §3.5, §5 P6). `<PA_HOME>/bus/ledger.jsonl` is an
 * append-only file of JSON lines, one per state change of a cross-machine
 * message, written by both ends of the link. It replaces the old
 * `<home>/bus-acks.jsonl` and `<home>/bus/acks.jsonl` (PLAN G4).
 *
 * A line carries keys in exactly this order: `ts, id, dir, peer, state,
 * reason`, then the optional `to, from, reader, deliveredTo`. It NEVER carries
 * a body: `busLedgerLine` emits only those keys, so a body handed to it by
 * mistake is dropped.
 *
 * Reading folds the lines to one record per `dir:id`: terminal states
 * (consumed, expired, refused) beat `accepted`, which beats `spooled`, which
 * beats `failed`; within one rank the later time wins. `notified` is not a
 * state but a flag on the record: the sender's unread-limit notice went out.
 *
 * The compatibility exports (`unackedPastTtl`, `BusAckEntry`,
 * `BUS_ACK_REALERT_TTL_MS`, and busAcksLedgerPath) keep bus-drain.ts and its
 * test compiling until P4 drops them; P15 removes them.
 */
import { join } from 'path';
import { readFile } from 'fs/promises';
import fs from 'fs-extra';
import lockfile from 'proper-lockfile';
import { safeLockOptions } from './safe-lock.js';
import { writeFileAtomic } from './atomic-write.js';
import { BUS_ID_RE } from './bus-queue.js';
import { busLedgerPath } from './bus-machines.js';

/** Quarantined envelopes and terminal ledger records live this long (7 days). */
export const BUS_QUARANTINE_TTL_MS = 604_800_000;
export const BUS_LEDGER_TTL_MS = 604_800_000;

/** The re-alert TTL for accepted-never-consumed mail (compatibility). */
export const BUS_ACK_REALERT_TTL_MS = 900_000;

export type BusLedgerDir = 'out' | 'in';
export type BusLedgerState =
  | 'spooled'
  | 'accepted'
  | 'refused'
  | 'consumed'
  | 'expired'
  | 'failed'
  | 'notified';

const DIRS: readonly string[] = ['out', 'in'];
const STATES: readonly string[] = ['spooled', 'accepted', 'refused', 'consumed', 'expired', 'failed', 'notified'];

export interface BusLedgerLine {
  /** ISO 8601. */
  ts: string;
  id: string;
  dir: BusLedgerDir;
  peer: string;
  state: BusLedgerState;
  /** A code (refusal code, failure code) or null. Never a body. */
  reason: string | null;
  to?: string;
  from?: string;
  reader?: string;
  deliveredTo?: string;
}

/** What `appendLedger` takes: `ts` defaults to now, `reason` to null. */
export type BusLedgerInput = Omit<BusLedgerLine, 'ts' | 'reason'> & { ts?: string; reason?: string | null };

/** One JSON line (no trailing newline), keys in the §3.5 order. Only the
 *  known keys are emitted; optional ones only when they are strings. */
export function busLedgerLine(l: BusLedgerLine): string {
  const o: Record<string, unknown> = {
    ts: l.ts,
    id: l.id,
    dir: l.dir,
    peer: l.peer,
    state: l.state,
    reason: l.reason ?? null,
  };
  for (const k of ['to', 'from', 'reader', 'deliveredTo'] as const) {
    if (typeof l[k] === 'string') o[k] = l[k];
  }
  return JSON.stringify(o);
}

function assertLine(l: BusLedgerLine): void {
  if (typeof l.id !== 'string' || !BUS_ID_RE.test(l.id)) throw new Error(`bus ledger: refusing id "${String(l.id)}" — expected bus-<12 hex>`);
  if (!DIRS.includes(l.dir)) throw new Error(`bus ledger: refusing dir "${String(l.dir)}"`);
  if (!STATES.includes(l.state)) throw new Error(`bus ledger: refusing state "${String(l.state)}"`);
  if (typeof l.peer !== 'string' || l.peer.length === 0) throw new Error('bus ledger: peer is required');
  if (typeof l.ts !== 'string' || !Number.isFinite(Date.parse(l.ts))) throw new Error(`bus ledger: ts must be ISO 8601, got "${String(l.ts)}"`);
}

/** Tolerant parse of one line: null for anything that is not a valid record. */
function parseLine(raw: string): BusLedgerLine | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  if (typeof r.ts !== 'string' || !Number.isFinite(Date.parse(r.ts))) return null;
  if (typeof r.id !== 'string' || !BUS_ID_RE.test(r.id)) return null;
  if (typeof r.dir !== 'string' || !DIRS.includes(r.dir)) return null;
  if (typeof r.peer !== 'string' || r.peer.length === 0) return null;
  if (typeof r.state !== 'string' || !STATES.includes(r.state)) return null;
  if (r.reason !== null && r.reason !== undefined && typeof r.reason !== 'string') return null;
  const line: BusLedgerLine = {
    ts: r.ts,
    id: r.id,
    dir: r.dir as BusLedgerDir,
    peer: r.peer,
    state: r.state as BusLedgerState,
    reason: (r.reason as string | null | undefined) ?? null,
  };
  for (const k of ['to', 'from', 'reader', 'deliveredTo'] as const) {
    if (typeof r[k] === 'string') line[k] = r[k] as string;
  }
  return line;
}

/** Lock target must exist before proper-lockfile can lock it. */
async function withLedgerLock<T>(fn: (path: string) => Promise<T>): Promise<T> {
  const path = busLedgerPath();
  await fs.ensureDir(join(path, '..'));
  await fs.appendFile(path, '', { flag: 'a' });
  const release = await lockfile.lock(path, safeLockOptions('bus-ledger', { retries: { retries: 60, minTimeout: 5, maxTimeout: 50 } }));
  try {
    return await fn(path);
  } finally {
    await release();
  }
}

/** Locked append of one line. */
export async function appendLedger(input: BusLedgerInput): Promise<void> {
  const line: BusLedgerLine = {
    ...input,
    ts: input.ts ?? new Date().toISOString(),
    reason: input.reason ?? null,
  };
  assertLine(line);
  const text = busLedgerLine(line) + '\n';
  await withLedgerLock(async (path) => {
    await fs.appendFile(path, text, 'utf8');
  });
}

/** Whole ledger, file order. Absent file → []. A corrupt line is skipped with
 *  a stderr warning, never silently: one bad line must not take the read path
 *  down, and must not hide a record. */
export async function readLedger(): Promise<BusLedgerLine[]> {
  let raw: string;
  try {
    raw = await readFile(busLedgerPath(), 'utf8');
  } catch {
    return [];
  }
  const out: BusLedgerLine[] = [];
  for (const text of raw.split('\n')) {
    if (!text.trim()) continue;
    const line = parseLine(text);
    if (line) {
      out.push(line);
    } else {
      console.warn(
        `[bus-acks] corrupt ledger line skipped in ${busLedgerPath()}: ${JSON.stringify(text.slice(0, 120))}`,
      );
    }
  }
  return out;
}

export interface BusLedgerRecord {
  /** `<dir>:<id>`. */
  key: string;
  id: string;
  dir: BusLedgerDir;
  peer: string;
  /** The winning state (never `notified`). */
  state: Exclude<BusLedgerState, 'notified'>;
  reason: string | null;
  /** Time of the winning line. */
  ts: string;
  /** Time of the `accepted` line, when one exists. */
  acceptedAt?: string;
  /** A `notified` line exists: the sender's unread-limit notice went out. */
  notified: boolean;
  to?: string;
  from?: string;
  reader?: string;
  deliveredTo?: string;
}

const RANK: Record<string, number> = { failed: 0, spooled: 1, accepted: 2, consumed: 3, expired: 3, refused: 3 };
const TERMINAL: readonly string[] = ['consumed', 'expired', 'refused'];

/** Fold lines to the latest record per `dir:id` (precedence, then time, then
 *  file order). Optional fields are kept from the winning line, falling back
 *  to the latest earlier line that carried them. */
export function foldLedger(lines: readonly BusLedgerLine[]): Map<string, BusLedgerRecord> {
  const map = new Map<string, BusLedgerRecord>();
  for (const l of lines) {
    const key = `${l.dir}:${l.id}`;
    let rec = map.get(key);
    if (!rec) {
      rec = { key, id: l.id, dir: l.dir, peer: l.peer, state: 'failed', reason: null, ts: '', notified: false };
      map.set(key, rec);
    }
    for (const k of ['to', 'from', 'reader', 'deliveredTo'] as const) {
      if (typeof l[k] === 'string') rec[k] = l[k];
    }
    if (l.state === 'notified') {
      rec.notified = true;
      continue;
    }
    if (l.state === 'accepted' && (rec.acceptedAt === undefined || Date.parse(l.ts) < Date.parse(rec.acceptedAt))) {
      rec.acceptedAt = l.ts;
    }
    const wins =
      rec.ts === '' ||
      RANK[l.state] > RANK[rec.state] ||
      (RANK[l.state] === RANK[rec.state] && Date.parse(l.ts) >= Date.parse(rec.ts));
    if (wins) {
      rec.state = l.state as BusLedgerRecord['state'];
      rec.reason = l.reason;
      rec.ts = l.ts;
      rec.peer = l.peer;
    }
  }
  return map;
}

/** Outbound messages the peer accepted that have gone unread for `limitMs`
 *  and whose limit notice has not been sent. */
export function outboundNeedingLimitNotice(
  records: Iterable<BusLedgerRecord>,
  now: number,
  limitMs: number,
): BusLedgerRecord[] {
  const out: BusLedgerRecord[] = [];
  for (const r of records) {
    if (r.dir !== 'out' || r.state !== 'accepted' || r.notified) continue;
    const since = Date.parse(r.acceptedAt ?? r.ts);
    if (Number.isFinite(since) && now - since >= limitMs) out.push(r);
  }
  return out;
}

/** Drop every line of each TERMINAL record whose winning time is older than
 *  `maxAgeMs`. Non-terminal records and corrupt lines are kept. */
export async function pruneLedger(opts: { maxAgeMs: number; now?: number }): Promise<{ pruned: number }> {
  const now = opts.now ?? Date.now();
  return await withLedgerLock(async (path) => {
    const lines = await readLedger();
    const folded = foldLedger(lines);
    const drop = new Set<string>();
    for (const [key, r] of folded) {
      if (TERMINAL.includes(r.state) && now - Date.parse(r.ts) > opts.maxAgeMs) drop.add(key);
    }
    if (drop.size === 0) return { pruned: 0 };
    // Rewrite from the raw text so a line that does not parse is kept as it
    // is (readLedger skips it; a rewrite from parsed lines would erase it).
    const raw = (await readFile(path, 'utf8')).split('\n').filter((t) => t.trim());
    const keep = raw.filter((t) => {
      const l = parseLine(t);
      return l === null || !drop.has(`${l.dir}:${l.id}`);
    });
    await writeFileAtomic(path, keep.join('\n') + (keep.length ? '\n' : ''));
    return { pruned: raw.length - keep.length };
  });
}

// ---------------------------------------------------------------------------
// Compatibility exports (bus-drain.ts and its test).

export interface BusAckEntry {
  msgId: string;
  /** ISO 8601 accept time. */
  acceptTs: string;
  consumedTs: string | null;
}

/** Compatibility: the ledger path under its old name. */
export function busAcksLedgerPath(): string {
  return busLedgerPath();
}

/** Records accepted but never consumed for at least the TTL, in the old entry
 *  shape. Reimplemented over the one ledger. */
export async function unackedPastTtl(opts?: { now?: number; ttlMs?: number }): Promise<BusAckEntry[]> {
  const now = opts?.now ?? Date.now();
  const ttlMs = opts?.ttlMs ?? BUS_ACK_REALERT_TTL_MS;
  const out: BusAckEntry[] = [];
  for (const r of foldLedger(await readLedger()).values()) {
    if (r.state !== 'accepted' || r.acceptedAt === undefined) continue;
    const at = Date.parse(r.acceptedAt);
    if (Number.isFinite(at) && now - at >= ttlMs) {
      out.push({ msgId: r.id, acceptTs: r.acceptedAt, consumedTs: null });
    }
  }
  return out;
}
