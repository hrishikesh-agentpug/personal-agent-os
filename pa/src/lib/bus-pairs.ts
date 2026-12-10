/**
 * The pairing record for cross-profile turns (`<PA_HOME>/bus/pairs.json`):
 * which local conversation is linked to which address on a peer, plus the
 * per-conversation streak and the last hour's events the turn bounds read.
 *
 * Writes go through `withPairs`, guarded by `<PA_HOME>/bus/pairs.lock`. Lock
 * order is `ingest.lock` → `pairs.lock` → a queue lock, never the reverse.
 * Never hold `pairs.lock` across a card or turn subprocess call.
 *
 * An absent file reads as empty. A file that does not parse (or is not version
 * 1) is set aside and the store starts empty, so it fails CLOSED: conversation
 * mail is refused `unpaired` until pairings form again.
 */
import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import { join } from 'path';
import lockfile from 'proper-lockfile';
import { writeFileAtomic } from './atomic-write.js';
import { busStateDir } from './bus-machines.js';
import { log } from './log.js';
import { safeLockOptions } from './safe-lock.js';

const MODULE = 'bus-pairs';

/** The operator's own profiles: only their mail is paired and starts turns. */
export const BUS_TURN_PROFILES = ['personal', 'work'] as const;
/** The wire address that asks the peer to pick (or open) the conversation. */
export const BUS_DOOR_ADDRESS = 'lane:inbox';
export const BUS_PAIRS_IDLE_MS = 30 * 86_400_000;
export const BUS_PAIRS_RECENT_OUT = 8;
export const BUS_PAIRS_EVENT_TTL_MS = 3_600_000;

export interface BusPairRow {
  peer: string;
  local: string;
  /** The peer's address; `''` while pending (sent to the door, no answer yet). */
  remote: string;
  openedBy: string;
  lastIn: string | null;
  recentOut: string[];
  lastActive: string;
}
export interface BusPairConv { streak: number; since: string }
export interface BusPairEvent { at: string; peer: string; local: string; kind: 'turn' | 'mint'; key: string }
export interface BusPairs { version: 1; rows: BusPairRow[]; convs: Record<string, BusPairConv>; events: BusPairEvent[] }

export function busPairsPath(): string {
  return join(busStateDir(), 'pairs.json');
}

export function isTurnProfile(profile: unknown): boolean {
  return (BUS_TURN_PROFILES as readonly unknown[]).includes(profile);
}

const emptyPairs = (): BusPairs => ({ version: 1, rows: [], convs: {}, events: [] });

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The parsed store, or null when the text is not a version-1 pairing record. */
function parsePairs(text: string): BusPairs | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(parsed) || parsed.version !== 1) return null;
  const { rows, convs, events } = parsed;
  if (!Array.isArray(rows) || !isObject(convs) || !Array.isArray(events)) return null;
  if (!rows.every((r) => isObject(r) && Array.isArray(r.recentOut))) return null;
  if (!events.every((e) => isObject(e))) return null;
  return parsed as unknown as BusPairs;
}

/** The file's text, or null when it is absent. Any other read failure throws:
 *  an unreadable store must never be overwritten with an empty one. */
async function readPairsText(): Promise<string | null> {
  try {
    return await readFile(busPairsPath(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function readPairs(): Promise<BusPairs> {
  const text = await readPairsText();
  return (text === null ? null : parsePairs(text)) ?? emptyPairs();
}

function prune(p: BusPairs, nowMs: number): void {
  p.rows = p.rows.filter((r) => nowMs - Date.parse(r.lastActive) <= BUS_PAIRS_IDLE_MS);
  p.events = p.events.filter((e) => nowMs - Date.parse(e.at) <= BUS_PAIRS_EVENT_TTL_MS);
  const linked = new Set(p.rows.map((r) => r.local));
  for (const key of Object.keys(p.convs)) {
    if (!linked.has(key)) delete p.convs[key];
  }
}

export async function withPairs<T>(fn: (p: BusPairs) => T | Promise<T>, nowMs: number = Date.now()): Promise<T> {
  await mkdir(busStateDir(), { recursive: true });
  const lockTarget = join(busStateDir(), 'pairs.lock');
  await writeFile(lockTarget, '', { flag: 'a' });
  const release = await lockfile.lock(
    lockTarget,
    safeLockOptions('bus-pairs', { stale: 120_000, retries: { retries: 40, minTimeout: 25, maxTimeout: 250 } }),
  );
  try {
    const text = await readPairsText();
    let pairs = text === null ? emptyPairs() : parsePairs(text);
    if (pairs === null) {
      const aside = `${busPairsPath()}.corrupt-${Date.now()}`;
      await rename(busPairsPath(), aside);
      log('warn', MODULE, `bus-pairs: pairs.json was not a pairing record; moved to ${aside} and starting empty`);
      pairs = emptyPairs();
    }
    const out = await fn(pairs);
    prune(pairs, nowMs);
    await writeFileAtomic(busPairsPath(), JSON.stringify(pairs, null, 2) + '\n');
    return out;
  } finally {
    await release().catch(() => {});
  }
}

/** The (peer, local) row used last; a tie goes to the later array index. */
export function pickActiveRow(p: BusPairs, peer: string, local: string): BusPairRow | undefined {
  let best: BusPairRow | undefined;
  for (const r of p.rows) {
    if (r.peer !== peer || r.local !== local) continue;
    if (!best || Date.parse(r.lastActive) >= Date.parse(best.lastActive)) best = r;
  }
  return best;
}

/** Record one id this side is about to send. `row` names the link it was sent
 *  on; null (or a row pruned meanwhile) opens a new pending row. */
export async function recordOutbound(a: {
  peer: string;
  local: string;
  id: string;
  nowMs: number;
  row: { remote: string; openedBy: string } | null;
}): Promise<void> {
  const lastActive = new Date(a.nowMs).toISOString();
  await withPairs((p) => {
    const target = a.row;
    const found = target
      ? p.rows.find((r) => r.peer === a.peer && r.local === a.local && r.remote === target.remote && r.openedBy === target.openedBy)
      : undefined;
    if (found) {
      found.recentOut = [...found.recentOut, a.id].slice(-BUS_PAIRS_RECENT_OUT);
      found.lastActive = lastActive;
      return;
    }
    p.rows.push({ peer: a.peer, local: a.local, remote: '', openedBy: a.id, lastIn: null, recentOut: [a.id], lastActive });
  }, a.nowMs);
}

export type GatePairingDecision =
  | { action: 'accept' }
  | { action: 'retarget'; local: string }
  | { action: 'keep' }
  | { action: 'refuse'; code: 'unpaired' | 'reply-mismatch' };

/**
 * The receiving gate's pairing check for mail from a turn peer. Conversation
 * mail (`local` = `conv:<id>`) is accepted only on an existing link, or as the
 * first answer on a pending one. Lane mail is re-targeted to the conversation
 * already linked to this sender, unless the sender asked for a fresh one.
 */
export async function gatePairing(a: {
  peer: string;
  kind: 'conversation' | 'lane';
  local: string;
  fromLocal: string;
  replyTo: string | null;
  fresh: boolean;
  id: string;
  nowMs: number;
  conversationExists: (convAddress: string) => Promise<boolean>;
}): Promise<GatePairingDecision> {
  const lastActive = new Date(a.nowMs).toISOString();
  return await withPairs<GatePairingDecision>(async (p) => {
    const touch = (row: BusPairRow): void => {
      row.lastIn = a.id;
      row.lastActive = lastActive;
    };
    if (a.kind === 'lane') {
      if (a.fresh) return { action: 'keep' };
      let row: BusPairRow | undefined;
      for (const r of p.rows) {
        if (r.peer !== a.peer || r.remote !== a.fromLocal) continue;
        if (!row || Date.parse(r.lastActive) >= Date.parse(row.lastActive)) row = r;
      }
      if (row && (await a.conversationExists(`conv:${row.local}`))) {
        touch(row);
        return { action: 'retarget', local: row.local };
      }
      return { action: 'keep' };
    }
    const conversation = a.local.slice('conv:'.length);
    const ofPeer = p.rows.filter((r) => r.peer === a.peer);
    const replyTo = a.replyTo;
    if (replyTo !== null && ofPeer.some((r) => r.local !== conversation && r.recentOut.includes(replyTo))) {
      return { action: 'refuse', code: 'reply-mismatch' };
    }
    const here = ofPeer.filter((r) => r.local === conversation);
    const bound = here.find((r) => r.remote === a.fromLocal);
    if (bound) {
      touch(bound);
      return { action: 'accept' };
    }
    if (replyTo !== null) {
      const pending = here.find((r) => r.remote === '' && r.recentOut.includes(replyTo));
      if (pending) {
        pending.remote = a.fromLocal;
        touch(pending);
        return { action: 'accept' };
      }
    }
    return { action: 'refuse', code: 'unpaired' };
  }, a.nowMs);
}
