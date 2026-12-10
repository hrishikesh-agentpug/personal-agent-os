/**
 * The cross-machine link (bus-unify P7; SPEC §3.3, §3.5, §3.7, §3.8, §5 P7).
 *
 * ONE module owns the whole state machine on both ends of the link:
 *   - the INBOUND GATE (`runBusIngest`): reads what the peer's receiver landed
 *     in `<PA_HOME>/bus/spool/<peer>/`, runs the privacy fence, and either
 *     queues the message locally or quarantines it. The spool directory name
 *     proves the peer; nothing in an envelope can claim a different one.
 *   - RECEIPTS: every inbound message gets a receipt (accepted / refused /
 *     consumed / expired) that goes back over the peer's transport — the ssh
 *     spool, or the same local directory drop the send path uses for a
 *     `transport: "local"` profile peer — from a durable outbox with backoff.
 *     A receipt is spooled under its own id, is never written to a queue, and
 *     carries a state and a code, never a body.
 *   - the OUTBOUND SEND (`sendCrossMachine`): checks, builds the wire envelope,
 *     spools it on the peer and waits for the peer's receipt. It never touches
 *     a queue file.
 *   - the RECEIVER INSTALL (`installBusReceiver`).
 *
 * Dependency direction: this file imports the ssh transport from
 * bus-deliver.ts; bus-deliver.ts imports nothing from here (no import cycle).
 *
 * Privacy invariants (pinned by tests): a refused envelope writes only below
 * `<PA_HOME>/bus/`; a receipt never enters a queue; no message body reaches
 * the ledger, a receipt, link health or a page.
 */
import { createHash, randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { chmod, mkdir, readFile, readdir, stat, unlink, writeFile } from 'fs/promises';
import { join, win32 } from 'path';
import lockfile from 'proper-lockfile';
import { paHome } from '../paths.js';
import { isProcessAlive } from '../worker-pids.js';
import { writeFileAtomic } from './atomic-write.js';
import { BUS_XM_KINDS, busAddressKind, parseBusAddress, type BusAddressKind } from './bus-addresses.js';
import {
  appendLedger,
  foldLedger,
  outboundNeedingLimitNotice,
  readLedger,
  type BusLedgerRecord,
} from './bus-acks.js';
import { deliverToMachineSpool, deliverToLocalSpool, type BusLocalDelivery, type BusSshDelivery, type BusSshDeps, type BusSshTarget } from './bus-deliver.js';
import {
  BUS_XM_MAX_BODY_CHARS,
  BUS_XM_MAX_BYTES,
  checkBusFence,
  type BusRefusalCode,
} from './bus-fence.js';
import { BUS_DOOR_ADDRESS, gatePairing, isTurnProfile } from './bus-pairs.js';
import {
  busLinkHealthPath,
  busOutboxPath,
  busQuarantineDir,
  busSpoolDir,
  busStateDir,
  readMachineList,
  senderProfile as defaultSenderProfile,
  type BusMachineEntry,
} from './bus-machines.js';
import {
  BUS_ADDRESS_RE,
  BUS_CARD_READER,
  BUS_CURSOR_FRESH_MS,
  BUS_ID_RE,
  BUS_MESSAGE_CLASSES,
  BUS_SYSTEM_ADDRESS,
  appendBusMessage,
  deliverBusMessage,
  listBusMessages,
  readBusCursor,
  readBusRegistry,
  resolveLiveFanoutTargets,
  validateAddress,
  validateBody,
  type BusEnvelope,
  type BusMessageClass,
  type BusOrigin,
  type BusSenderProfile,
} from './bus-queue.js';
import { log } from './log.js';
import { notifyUser } from './notify.js';
import { redactSecrets } from './redact.js';
import { safeLockOptions } from './safe-lock.js';
import { voiceInboxLedgerPath, voiceInboxTaskRow, voiceInboxTenantRole } from './voice-inbox-ledger.js';
import { TOPIC_KEY_RE, readVoiceInboxRoutingFileConfig } from './voice-inbox-routing-config.js';
import { BUS_LIMIT_NOTICE_MS, sendSenderNotice } from './maintenance/jobs/bus-drain.js';
import type { MaintenanceJobContext, MaintenanceJobResult } from './maintenance/types.js';

const MODULE = 'bus-ingest';

export const BUS_XM_INTAKE_PER_HOUR = 60;
export const BUS_XM_ACCEPT_WAIT_MS = 150_000;
export const BUS_RECEIPT_TTL_MS = 86_400_000;
export const BUS_RECEIPT_BACKOFF_BASE_MS = 60_000;
export const BUS_LINK_UNCONFIRMED_ALERT_MS = 1_800_000;

const RECEIPT_BACKOFF_CAP_MS = 900_000;
const RECEIPT_POLL_MS = 2_000;
const HOUR_MS = 3_600_000;
const PAGE_REFUSED_SUBJECT = 'A message from the other computer was refused';
const PAGE_LINK_SUBJECT = 'Messages to the other computer are not being confirmed';
const PAGE_REFUSED_DEDUP_MS = HOUR_MS;
const PAGE_LINK_DEDUP_MS = 6 * HOUR_MS;
/** Quarantine files written per peer per rolling hour. Past the cap a refusal
 *  is still ledgered, answered and paged, but its envelope is not kept: an
 *  authenticated peer flooding refusable mail cannot fill the disk. */
const QUARANTINE_PER_PEER_PER_HOUR = BUS_XM_INTAKE_PER_HOUR;

export type BusSendFailure =
  | 'bad-address'
  | 'unknown-machine'
  | 'no-self'
  | 'no-route'
  | 'member-context'
  | 'missing-profile'
  | 'class-denied'
  | 'oversize'
  | 'secret-pattern'
  | 'transport-failed'
  | 'refused'
  | 'accept-timeout';

export interface CrossMachineSendResult {
  ok: boolean;
  id: string;
  peer?: string;
  code?: BusSendFailure;
  refusal?: BusRefusalCode;
  detail?: string;
  acceptedAt?: string;
}

export interface BusIngestDeps {
  nowFn?: () => number;
  /** ssh invocation seam (the transport's own). Tests never open a connection. */
  sshRunFn?: BusSshDeps['sshRunFn'];
  machineListFn?: () => Promise<BusMachineEntry[]>;
  notifyFn?: typeof notifyUser;
  addresseeExistsFn?: (local: string, kind: BusAddressKind) => Promise<boolean>;
  senderProfileFn?: () => BusSenderProfile | undefined;
  /** The `lane:<key>` the door alias stands for (default: the configured inbox topic). */
  doorLaneFn?: () => string | undefined;
  sleepFn?: (ms: number) => Promise<void>;
}

type ReceiptState = 'accepted' | 'refused' | 'consumed' | 'expired';
const RECEIPT_STATES: readonly string[] = ['accepted', 'refused', 'consumed', 'expired'];

interface WireReceipt {
  kind: 'receipt';
  id: string;
  re: string;
  state: ReceiptState;
  reason: string | null;
  reader: string | null;
  ts: string;
  from: string;
  sender_profile: BusSenderProfile;
}

interface OutboxEntry {
  peer: string;
  receipt: WireReceipt;
  createdAt: string;
  attempts: number;
  nextAt: string;
}

interface PeerHealth {
  lastAttemptAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  lastReceiptAt: string | null;
}

const nowOf = (deps?: BusIngestDeps): number => (deps?.nowFn ? deps.nowFn() : Date.now());
const iso = (ms: number): string => new Date(ms).toISOString();

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw && /^\d+$/.test(raw) && Number(raw) > 0) return Number(raw);
  return fallback;
}

const acceptWaitMs = (): number => envPositiveInt('PA_BUS_ACCEPT_WAIT_MS', BUS_XM_ACCEPT_WAIT_MS);
const receiptBackoffBaseMs = (): number => envPositiveInt('PA_BUS_RECEIPT_BACKOFF_MS', BUS_RECEIPT_BACKOFF_BASE_MS);
const limitNoticeMs = (): number => envPositiveInt('PA_BUS_LIMIT_MS', BUS_LIMIT_NOTICE_MS);

export const newBusId = (): string => `bus-${randomBytes(6).toString('hex')}`;

// ---------------------------------------------------------------------------
// Locking

function lockPath(): string {
  return join(busStateDir(), 'ingest.lock');
}

async function acquireIngestLock(): Promise<() => Promise<void>> {
  await mkdir(busStateDir(), { recursive: true });
  const path = lockPath();
  await writeFile(path, '', { flag: 'a' });
  return await lockfile.lock(
    path,
    safeLockOptions('bus-ingest', { stale: 120_000, retries: { retries: 40, minTimeout: 25, maxTimeout: 250 } }),
  );
}

// ---------------------------------------------------------------------------
// State files: outbox and link health

function parseJsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      log('warn', MODULE, 'bus-ingest: skipped a corrupt outbox line');
    }
  }
  return out;
}

async function readOutbox(): Promise<OutboxEntry[]> {
  let text: string;
  try {
    text = await readFile(busOutboxPath(), 'utf8');
  } catch {
    return [];
  }
  const out: OutboxEntry[] = [];
  for (const raw of parseJsonLines(text)) {
    const e = raw as Partial<OutboxEntry> | null;
    if (
      e && typeof e.peer === 'string' && e.receipt && typeof e.receipt === 'object' &&
      typeof e.createdAt === 'string' && typeof e.attempts === 'number' && typeof e.nextAt === 'string'
    ) {
      out.push(e as OutboxEntry);
    }
  }
  return out;
}

async function writeOutbox(entries: readonly OutboxEntry[]): Promise<void> {
  await mkdir(busStateDir(), { recursive: true });
  await writeFileAtomic(busOutboxPath(), entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
}

async function readHealthFile(): Promise<Record<string, PeerHealth>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(busLinkHealthPath(), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, PeerHealth>;
  } catch {
    /* absent or corrupt: start empty */
  }
  return {};
}

function emptyHealth(): PeerHealth {
  return { lastAttemptAt: null, lastOkAt: null, lastError: null, consecutiveFailures: 0, lastReceiptAt: null };
}

async function updateHealth(peer: string, nowMs: number, change: 'ok' | 'fail' | 'receipt', error?: string): Promise<void> {
  try {
    const all = await readHealthFile();
    const h: PeerHealth = { ...emptyHealth(), ...(all[peer] ?? {}) };
    if (change === 'ok') {
      h.lastAttemptAt = iso(nowMs);
      h.lastOkAt = iso(nowMs);
      h.lastError = null;
      h.consecutiveFailures = 0;
    } else if (change === 'fail') {
      h.lastAttemptAt = iso(nowMs);
      h.lastError = error ?? 'transport-failed';
      h.consecutiveFailures += 1;
    } else {
      h.lastReceiptAt = iso(nowMs);
    }
    all[peer] = h;
    await mkdir(busStateDir(), { recursive: true });
    await writeFileAtomic(busLinkHealthPath(), JSON.stringify(all, null, 2) + '\n');
  } catch (err) {
    log('warn', MODULE, `bus-ingest: could not update link health for ${peer}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The link-health record per peer (`{}` when none yet). Never throws. */
export async function readLinkHealth(): Promise<Record<string, unknown>> {
  return await readHealthFile();
}

// ---------------------------------------------------------------------------
// Machine list helpers

interface Topology {
  self: BusMachineEntry | undefined;
  peers: BusMachineEntry[];
  all: BusMachineEntry[];
}

async function topology(deps?: BusIngestDeps): Promise<Topology> {
  const all = await (deps?.machineListFn ?? readMachineList)();
  const selves = all.filter((e) => e.self);
  return { self: selves.length === 1 ? selves[0] : undefined, peers: all.filter((e) => !e.self), all };
}

function sshTarget(route: NonNullable<BusMachineEntry['route']>): BusSshTarget {
  return { host: route.host, user: route.user, port: route.port, keyPath: route.keyPath, knownHosts: route.knownHosts };
}

// ---------------------------------------------------------------------------
// Addressee existence (the fence's probe)

async function defaultAddresseeExists(local: string, kind: BusAddressKind): Promise<boolean> {
  if (kind === 'session') {
    const registry = await readBusRegistry();
    const row = registry[local];
    if (!row) return false;
    if (typeof row.pid === 'number' && isProcessAlive(row.pid)) return true;
    const cursor = await readBusCursor(local);
    const at = cursor?.last_event_at ? Date.parse(cursor.last_event_at) : NaN;
    return Number.isFinite(at) && Date.now() - at < BUS_CURSOR_FRESH_MS;
  }
  if (kind === 'mailbox') {
    return (await resolveLiveFanoutTargets(undefined, local, await readBusRegistry())).length > 0;
  }
  if (kind === 'conversation') {
    const root = local.slice('conv:'.length);
    const row = voiceInboxTaskRow(root);
    if (!row || row.conversation_id !== root) return false;
    // A member conversation reads as unknown: its existence is never revealed.
    return voiceInboxTenantRole(voiceInboxLedgerPath(), row.tenant_id) === 'operator';
  }
  if (kind === 'lane') {
    return existsSync(join(paHome(), 'voice-inbox', 'lane-threads', `${local.slice('lane:'.length)}.json`));
  }
  return false;
}

// ---------------------------------------------------------------------------
// Receipts

function makeReceipt(self: BusMachineEntry, re: string, state: ReceiptState, reason: string | null, reader: string | null, nowMs: number): WireReceipt {
  return {
    kind: 'receipt',
    id: newBusId(),
    re,
    state,
    reason,
    reader,
    ts: iso(nowMs),
    from: `${self.name}/${BUS_SYSTEM_ADDRESS}`,
    sender_profile: self.profile as BusSenderProfile,
  };
}

function queueReceipt(outbox: OutboxEntry[], peer: string, receipt: WireReceipt, nowMs: number): void {
  outbox.push({ peer, receipt, createdAt: iso(nowMs), attempts: 0, nextAt: iso(nowMs) });
}

const SAFE_CODE_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** Validate and apply one inbound receipt. Returns true when applied. */
async function handleReceipt(
  peer: BusMachineEntry,
  raw: unknown,
  selfName: string | undefined,
  deps: BusIngestDeps | undefined,
  nowMs: number,
): Promise<boolean> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const drop = (why: string): boolean => {
    log('warn', MODULE, `bus-ingest: dropped a receipt from ${peer.name}: ${why}`);
    return false;
  };
  if (r.kind !== 'receipt') return drop('not a receipt');
  if (typeof r.re !== 'string' || !BUS_ID_RE.test(r.re)) return drop('bad re');
  if (typeof r.id !== 'string' || !BUS_ID_RE.test(r.id)) return drop('bad id');
  if (typeof r.state !== 'string' || !RECEIPT_STATES.includes(r.state)) return drop('bad state');
  if (typeof r.from !== 'string') return drop('bad from');
  const fromParts = r.from.split('/');
  if (fromParts.length !== 2 || fromParts[0] !== peer.name) return drop('from machine does not match the peer');
  if (peer.profile === undefined || r.sender_profile !== peer.profile) return drop('sender_profile does not match the peer');
  const state = r.state as ReceiptState;
  const reason = typeof r.reason === 'string' && SAFE_CODE_RE.test(r.reason) ? r.reason : null;
  const reader =
    typeof r.reader === 'string' && (r.reader === 'unknown' || (BUS_ADDRESS_RE.test(r.reader) && validateAddress(r.reader).ok))
      ? r.reader
      : null;

  const lines = await readLedger();
  const rec = foldLedger(lines).get(`out:${r.re}`);
  if (!rec || rec.peer !== peer.name) return drop('re does not name an outbound message to this peer');

  await updateHealth(peer.name, nowMs, 'receipt');
  if (rec.state === state && (state !== 'consumed' || rec.reader === reader)) return true; // already recorded
  await appendLedger({
    id: r.re,
    dir: 'out',
    peer: peer.name,
    state,
    reason,
    ts: iso(nowMs),
    ...(reader ? { reader } : {}),
  });
  if (state === 'expired' && rec.from && rec.to) {
    await sendSenderNotice(
      { id: rec.id, from: rec.from, to: rec.to, ts: rec.ts },
      'xm-expiry',
      { peer: peer.name, selfMachine: selfName },
    ).catch(() => false);
  }
  return true;
}

async function spoolFiles(peer: string): Promise<Array<{ name: string; path: string; mtimeMs: number; size: number }>> {
  const dir = busSpoolDir(peer);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: Array<{ name: string; path: string; mtimeMs: number; size: number }> = [];
  for (const name of names) {
    // Exact `bus-<12 lowercase hex>` only (BUS_ID_RE is anchored). A
    // local-transport writer lands a hidden `.bus-<id>.tmp` and renames it into
    // place, so dotfiles, `.tmp` siblings and strays are skipped here — never
    // read, never unlinked, so the gate cannot race a half-written file.
    if (!BUS_ID_RE.test(name)) continue;
    try {
      const st = await stat(join(dir, name));
      if (st.isFile()) out.push({ name, path: join(dir, name), mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      /* vanished */
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : 1));
}

async function receiptPass(peers: BusMachineEntry[], selfName: string | undefined, deps: BusIngestDeps | undefined, nowMs: number): Promise<number> {
  let handled = 0;
  for (const peer of peers) {
    if (peer.profile === undefined) continue;
    for (const f of await spoolFiles(peer.name)) {
      if (f.size > BUS_XM_MAX_BYTES) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(f.path, 'utf8'));
      } catch {
        continue; // the gate quarantines unparsable files
      }
      if (!parsed || typeof parsed !== 'object' || (parsed as Record<string, unknown>).kind !== 'receipt') continue;
      if (await handleReceipt(peer, parsed, selfName, deps, nowMs)) handled++;
      await unlink(f.path).catch(() => {});
    }
  }
  return handled;
}

/** Process the receipts waiting in the spool (one peer, or every peer). Takes
 *  the ingest lock; gives up quietly (0) when it cannot. Leaves message files
 *  for the gate. Never throws. */
export async function processInboundReceipts(opts?: { peer?: string; deps?: BusIngestDeps }): Promise<number> {
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireIngestLock();
  } catch {
    return 0;
  }
  try {
    const topo = await topology(opts?.deps);
    const peers = topo.peers.filter((p) => opts?.peer === undefined || p.name === opts.peer);
    return await receiptPass(peers, topo.self?.name, opts?.deps, nowOf(opts?.deps));
  } catch (err) {
    log('warn', MODULE, `bus-ingest: receipt pass failed: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  } finally {
    await release().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Outbound send

function busContentHash(to: string, body: unknown, replyTo: string | null): string {
  return createHash('sha256').update(`${to}|${JSON.stringify(body)}|${replyTo}`).digest('hex').slice(0, 16);
}

/** The wire envelope of one peer message (the only place it is built). */
export function buildPeerWire(a: {
  id: string;
  selfName: string;
  wireTo: string;
  from: string;
  body: string;
  replyTo: string | null;
  profile: BusSenderProfile;
  cls: BusMessageClass;
  ts: string;
  fresh?: boolean;
}) {
  return {
    id: a.id,
    from: `${a.selfName}/${a.from}`,
    to: a.wireTo,
    ts: a.ts,
    hops: 0,
    reply_to: a.replyTo,
    body: a.body,
    hash: busContentHash(a.wireTo, a.body, a.replyTo),
    sender_profile: a.profile,
    class: a.cls,
    kind: 'message' as const,
    ...(a.fresh ? { fresh: true as const } : {}),
  };
}

/**
 * Send one message to a peer, over ssh or (for a `transport: "local"` profile
 * peer on this machine) as a directory drop. By default it then waits for the
 * peer's receipt; `wait: false` returns once the message is spooled.
 * `beforeSpool` runs after every local check has passed.
 */
export async function sendCrossMachine(
  input: {
    to: string;
    from: string;
    body: string;
    replyTo?: string | null;
    class?: BusMessageClass;
    fresh?: boolean;
    id?: string;
    beforeSpool?: (id: string) => Promise<void>;
  },
  deps?: BusIngestDeps,
  opts?: { wait?: boolean },
): Promise<CrossMachineSendResult> {
  const id = input.id ?? newBusId();
  const fail = (code: BusSendFailure, detail: string, extra?: Partial<CrossMachineSendResult>): CrossMachineSendResult => ({
    ok: false,
    id,
    code,
    detail,
    ...extra,
  });
  if (!BUS_ID_RE.test(id)) return fail('bad-address', 'the message id is not a bus id');

  // 1. The §3.8 sender checks, in order, with no ledger writes.
  const parsed = parseBusAddress(input.to);
  if (!parsed.ok || parsed.machine === undefined) {
    return fail('bad-address', parsed.ok ? 'the address has no machine prefix' : parsed.error);
  }
  const peerName = parsed.machine;
  const local = parsed.session;
  if (local !== BUS_DOOR_ADDRESS && (!validateAddress(local).ok || !BUS_XM_KINDS.includes(busAddressKind(local)))) {
    return fail('bad-address', `"${local}" is not an address a message can cross machines to`);
  }
  if (typeof input.from !== 'string' || input.from.includes('/') || !validateAddress(input.from).ok) {
    return fail('bad-address', 'the sender address is not a valid local address');
  }
  if (typeof input.body !== 'string' || input.body.length === 0) {
    return fail('bad-address', 'the message body must be a non-empty string');
  }
  const topo = await topology(deps);
  const peer = topo.all.find((e) => e.name === peerName);
  if (!peer) return fail('unknown-machine', `no machine named "${peerName}" in the machine list`);
  if (!topo.self) return fail('no-self', 'the machine list does not name exactly one self machine');
  if (peer.self) return fail('bad-address', `"${peerName}" is this machine`);
  const localHome = peer.transport === 'local' ? peer.paHome : undefined;
  const route = peer.transport === 'local' ? undefined : peer.route;
  if (peer.transport === 'local' && !localHome) {
    return fail('no-route', `the machine list has no local home for "${peerName}"`);
  }
  if (peer.transport !== 'local' && !route) return fail('no-route', `the machine list has no route to "${peerName}"`);
  if (process.env.PA_WORKER_TENANT_ROLE === 'member') {
    return fail('member-context', 'a member context cannot send across machines');
  }
  const profile = (deps?.senderProfileFn ?? defaultSenderProfile)();
  if (!profile) return fail('missing-profile', 'this install has no profile in pa-profile.json');
  const cls: BusMessageClass = input.class ?? 'coordination';
  if (!(BUS_MESSAGE_CLASSES as readonly string[]).includes(cls) || cls !== 'coordination') {
    return fail('class-denied', 'only the coordination class crosses machines');
  }
  const wire = buildPeerWire({
    id,
    selfName: topo.self.name,
    wireTo: `${peerName}/${local}`,
    from: input.from,
    body: input.body,
    replyTo: input.replyTo ?? null,
    profile,
    cls,
    ts: iso(nowOf(deps)),
    fresh: input.fresh,
  });
  const json = JSON.stringify(wire);
  if (input.body.length > BUS_XM_MAX_BODY_CHARS || Buffer.byteLength(json, 'utf8') > BUS_XM_MAX_BYTES) {
    return fail('oversize', `a cross-machine message is at most ${BUS_XM_MAX_BODY_CHARS} characters and ${BUS_XM_MAX_BYTES} bytes on the wire`);
  }
  if (redactSecrets(input.body) !== input.body) {
    return fail('secret-pattern', 'the body matches a secret pattern');
  }
  await input.beforeSpool?.(id);

  // 3. Spool it on the peer. A local peer keeps no link health.
  const sent: BusSshDelivery | BusLocalDelivery = localHome
    ? await deliverToLocalSpool(localHome, topo.self.name, id, json)
    : await deliverToMachineSpool(sshTarget(route!), id, json, { deps: { sshRunFn: deps?.sshRunFn } });
  const sentAt = nowOf(deps);
  const ledgerBase = { id, dir: 'out' as const, peer: peerName, to: local, from: wire.from };
  if (!sent.ok) {
    await appendLedger({ ...ledgerBase, state: 'failed', reason: 'transport-failed', ts: iso(sentAt) });
    if (!localHome) await updateHealth(peerName, sentAt, 'fail', 'transport-failed');
    return fail('transport-failed', sent.reason, { peer: peerName });
  }
  await appendLedger({ ...ledgerBase, state: 'spooled', reason: null, ts: iso(sentAt) });
  if (!localHome) await updateHealth(peerName, sentAt, 'ok');
  if (opts?.wait === false) return { ok: true, id, peer: peerName };

  // 6. Wait for the peer's receipt.
  const sleep = deps?.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = acceptWaitMs();
  const deadline = sentAt + waitMs;
  for (;;) {
    await processInboundReceipts({ peer: peerName, deps });
    const rec = foldLedger(await readLedger()).get(`out:${id}`);
    if (rec?.state === 'accepted' || rec?.state === 'consumed' || rec?.state === 'expired') {
      return { ok: true, id, peer: peerName, acceptedAt: rec.acceptedAt ?? rec.ts };
    }
    if (rec?.state === 'refused') {
      return fail('refused', `refused by ${peerName} (${rec.reason ?? 'no code'})`, {
        peer: peerName,
        refusal: (rec.reason ?? undefined) as BusRefusalCode | undefined,
      });
    }
    if (nowOf(deps) >= deadline) break;
    await sleep(RECEIPT_POLL_MS);
  }
  return fail(
    'accept-timeout',
    `spooled on ${peerName} but not confirmed within ${Math.round(waitMs / 1000)} s; it may still be accepted — check 'pa bus status ${id}' before resending`,
    { peer: peerName },
  );
}

// ---------------------------------------------------------------------------
// The inbound gate

async function writeQuarantine(id: string, envelope: unknown, peer: string, code: string, reason: string, nowMs: number): Promise<void> {
  const dir = busQuarantineDir();
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(
    join(dir, `${id}.json`),
    JSON.stringify({ envelope, peer, code, reason, ts: iso(nowMs) }, null, 2) + '\n',
  );
}

async function refusalPage(
  deps: BusIngestDeps | undefined,
  peer: BusMachineEntry,
  id: string,
  code: string,
): Promise<void> {
  const notify = deps?.notifyFn ?? notifyUser;
  try {
    await notify(
      PAGE_REFUSED_SUBJECT,
      [`From: ${peer.name} (${peer.profile})`, `Message: ${id}`, `Reason: ${code}`].join('\n'),
      { dedupKey: `bus-refused:${peer.name}:${code}`, dedupWindowMs: PAGE_REFUSED_DEDUP_MS, severity: 'warn' },
    );
  } catch (err) {
    log('warn', MODULE, `bus-ingest: refusal page failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Refuse one inbound message: quarantine, ledger, receipt, page. */
async function refuseInbound(args: {
  self: BusMachineEntry;
  peer: BusMachineEntry;
  id: string;
  envelope: unknown;
  code: string;
  reason: string;
  nowMs: number;
  outbox: OutboxEntry[];
  /** Refusals of this peer in the rolling hour so far (the quarantine cap). */
  quota: { refused: number };
  deps?: BusIngestDeps;
}): Promise<void> {
  const { self, peer, id, envelope, code, reason, nowMs, outbox, quota, deps } = args;
  if (quota.refused < QUARANTINE_PER_PEER_PER_HOUR) {
    await writeQuarantine(id, envelope, peer.name, code, reason, nowMs);
  }
  quota.refused++;
  await appendLedger({ id, dir: 'in', peer: peer.name, state: 'refused', reason: code, ts: iso(nowMs) });
  queueReceipt(outbox, peer.name, makeReceipt(self, id, 'refused', code, null, nowMs), nowMs);
  await refusalPage(deps, peer, id, code);
}

/** appendBusMessage's strict ts form (bus-queue.ts isStrictIso). */
const STORABLE_TS_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;

/** The lane this install's door alias stands for: the configured inbox topic. */
function defaultDoorLane(): string | undefined {
  const key = readVoiceInboxRoutingFileConfig().inboxTopic?.trim();
  return key && TOPIC_KEY_RE.test(key) ? `lane:${key}` : undefined;
}

const PAIRING_REFUSALS = {
  unpaired: 'ingest: no pairing links this conversation to the sender',
  'reply-mismatch': 'ingest: reply_to names a message sent from another conversation',
} as const;

const ownerReader = (address: string, kind: BusAddressKind): string =>
  kind === 'conversation' || kind === 'lane' ? BUS_CARD_READER : address;

export async function runBusIngest(ctx: MaintenanceJobContext, deps?: BusIngestDeps): Promise<MaintenanceJobResult> {
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireIngestLock();
  } catch {
    return { touched: 0, detail: { skipped: 'locked' } };
  }
  const nowMs = deps?.nowFn ? deps.nowFn() : ctx.now;
  const detail: Record<string, number> = { accepted: 0, refused: 0, duplicates: 0, receipts: 0, consumed: 0, sent: 0 };
  try {
    const topo = await topology(deps);
    const self = topo.self;
    if (!self || self.profile === undefined) return { touched: 0, detail: { skipped: 1 } };
    const peers = topo.peers.filter((p) => p.profile !== undefined);
    const outbox = await readOutbox();
    const exists = deps?.addresseeExistsFn ?? defaultAddresseeExists;
    const doorLane = deps?.doorLaneFn?.() ?? defaultDoorLane();

    // 1. The spool of each peer, oldest first.
    for (const peer of peers) {
      const files = await spoolFiles(peer.name);
      if (files.length === 0) continue;
      let ledger = foldLedger(await readLedger());
      const hourAgo = nowMs - HOUR_MS;
      const recent = (await readLedger()).filter((l) => l.dir === 'in' && l.peer === peer.name && Date.parse(l.ts) > hourAgo);
      let intake = recent.filter((l) => l.state === 'accepted').length;
      const quota = { refused: recent.filter((l) => l.state === 'refused').length };
      for (const f of files) {
        const id = f.name;
        try {
          if (f.size > BUS_XM_MAX_BYTES) {
            await refuseInbound({ self, peer, id, envelope: null, code: 'oversize', reason: `spool file over ${BUS_XM_MAX_BYTES} bytes`, nowMs, outbox, quota, deps });
            detail.refused++;
            await unlink(f.path).catch(() => {});
            continue;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(await readFile(f.path, 'utf8'));
          } catch {
            await refuseInbound({ self, peer, id, envelope: null, code: 'bad-shape', reason: 'spool file is not JSON', nowMs, outbox, quota, deps });
            detail.refused++;
            await unlink(f.path).catch(() => {});
            continue;
          }
          const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
          if (obj && obj.kind === 'receipt') {
            if (await handleReceipt(peer, obj, self.name, deps, nowMs)) detail.receipts++;
            await unlink(f.path).catch(() => {});
            continue;
          }
          // A repeat id: resend the original receipt, queue nothing.
          const known = ledger.get(`in:${id}`);
          if (known && known.peer === peer.name && ['accepted', 'refused', 'consumed', 'expired'].includes(known.state)) {
            queueReceipt(outbox, peer.name, makeReceipt(self, id, known.state as ReceiptState, 'duplicate', known.reader ?? null, nowMs), nowMs);
            detail.duplicates++;
            await unlink(f.path).catch(() => {});
            continue;
          }
          const verdict = await checkBusFence(parsed, {
            peer: peer.name,
            peerProfile: peer.profile,
            selfMachine: self.name,
            addresseeExists: async (local, kind) => exists(local, kind),
            doorLane,
          });
          if (!verdict.allowed) {
            await refuseInbound({ self, peer, id, envelope: parsed, code: verdict.code, reason: verdict.reason, nowMs, outbox, quota, deps });
            detail.refused++;
            await unlink(f.path).catch(() => {});
            continue;
          }
          const env = obj as Record<string, any>;
          if (env.id !== id) {
            await refuseInbound({ self, peer, id, envelope: parsed, code: 'bad-shape', reason: 'ingest: id does not match the spool file name', nowMs, outbox, quota, deps });
            detail.refused++;
            await unlink(f.path).catch(() => {});
            continue;
          }
          // The queue is stricter than the fence on two fields (ts must be UTC
          // `Z` with at most 3 fraction digits; a whitespace-only body is
          // empty). Refuse here, or the file would fail the append on every
          // pass and never be unlinked or answered.
          if (!STORABLE_TS_RE.test(String(env.ts)) || !validateBody(env.body).ok) {
            await refuseInbound({ self, peer, id, envelope: parsed, code: 'bad-shape', reason: 'ingest: ts or body cannot be stored in a queue', nowMs, outbox, quota, deps });
            detail.refused++;
            await unlink(f.path).catch(() => {});
            continue;
          }
          if (intake >= BUS_XM_INTAKE_PER_HOUR) {
            await refuseInbound({ self, peer, id, envelope: parsed, code: 'rate-limited', reason: `more than ${BUS_XM_INTAKE_PER_HOUR} messages from this computer in an hour`, nowMs, outbox, quota, deps });
            detail.refused++;
            await unlink(f.path).catch(() => {});
            continue;
          }
          // The pairing check: conversation and lane mail from one of the
          // operator's own profiles. Every other peer's mail skips it.
          let target = verdict.local;
          let targetKind = verdict.kind;
          const turnMail = isTurnProfile(peer.profile) && (verdict.kind === 'conversation' || verdict.kind === 'lane');
          if (turnMail) {
            const decision = await gatePairing({
              peer: peer.name,
              kind: verdict.kind as 'conversation' | 'lane',
              local: verdict.local,
              fromLocal: (env.from as string).split('/')[1],
              replyTo: (env.reply_to ?? null) as string | null,
              fresh: env.fresh === true,
              id,
              nowMs,
              conversationExists: (a) => exists(a, 'conversation'),
            });
            if (decision.action === 'refuse') {
              await refuseInbound({ self, peer, id, envelope: parsed, code: decision.code, reason: PAIRING_REFUSALS[decision.code], nowMs, outbox, quota, deps });
              detail.refused++;
              await unlink(f.path).catch(() => {});
              continue;
            }
            if (decision.action === 'retarget') {
              target = `conv:${decision.local}`;
              targetKind = 'conversation';
            }
          }
          const origin: BusOrigin = {
            machine: peer.name,
            profile: peer.profile as BusSenderProfile,
            acceptedAt: iso(nowMs),
            ...(turnMail ? { turn: true as const } : {}),
          };
          const common = {
            from: env.from as string,
            body: env.body as string,
            reply_to: (env.reply_to ?? null) as string | null,
            hops: (env.hops as number) + 1,
            sender_profile: env.sender_profile as BusSenderProfile,
            class: env.class as BusMessageClass,
            id,
            ts: env.ts as string,
            origin,
          };
          let deliveredTo: string;
          if (targetKind === 'mailbox') {
            const r = await deliverBusMessage({ ...common, to: target });
            deliveredTo = (r.delivered && r.delivered.length > 0 ? r.delivered : [target]).join(',');
          } else {
            await appendBusMessage({ ...common, to: target, fresh: targetKind === 'lane' && env.fresh === true });
            deliveredTo = target;
          }
          await appendLedger({
            id, dir: 'in', peer: peer.name, state: 'accepted', reason: null, ts: iso(nowMs),
            to: target, from: common.from, deliveredTo,
          });
          queueReceipt(outbox, peer.name, makeReceipt(self, id, 'accepted', null, null, nowMs), nowMs);
          intake++;
          detail.accepted++;
          await unlink(f.path).catch(() => {});
          ledger = foldLedger(await readLedger());
        } catch (err) {
          // Leave the file for the next pass; one bad file never stops the rest.
          log('warn', MODULE, `bus-ingest: could not process ${id} from ${peer.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // 2. Reconcile consumed. Steps 2 and 3 never stop the outbox flush: a
    // throw here would drop the receipts step 1 queued after their spool
    // files were already unlinked.
    try {
      const records = foldLedger(await readLedger());
      for (const r of records.values()) {
        if (r.dir !== 'in' || r.state !== 'accepted' || !r.deliveredTo) continue;
        let reader: string | undefined;
        let present = false;
        for (const addr of r.deliveredTo.split(',')) {
          if (!addr) continue;
          let queue: BusEnvelope[] = [];
          try {
            queue = await listBusMessages(addr);
          } catch {
            continue;
          }
          const e = queue.find((x) => x.id === r.id);
          if (!e) continue;
          present = true;
          const owner = ownerReader(addr, busAddressKind(addr));
          if ((e.readBy ?? []).includes(owner)) {
            reader = owner;
            break;
          }
        }
        if (reader === undefined && present) continue;
        const finalReader = reader ?? 'unknown';
        await appendLedger({ id: r.id, dir: 'in', peer: r.peer, state: 'consumed', reason: null, reader: finalReader, ts: iso(nowMs) });
        queueReceipt(outbox, r.peer, makeReceipt(self, r.id, 'consumed', null, finalReader, nowMs), nowMs);
        detail.consumed++;
      }
    } catch (err) {
      log('warn', MODULE, `bus-ingest: consumed reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 3. Outbound limit notices.
    try {
      const afterConsume = foldLedger(await readLedger());
      for (const r of outboundNeedingLimitNotice(afterConsume.values(), nowMs, limitNoticeMs())) {
        if (r.from && r.to) {
          await sendSenderNotice(
            { id: r.id, from: r.from, to: r.to, ts: r.acceptedAt ?? r.ts },
            'xm-limit',
            { peer: r.peer, selfMachine: self.name },
          ).catch(() => false);
        }
        await appendLedger({ id: r.id, dir: 'out', peer: r.peer, state: 'notified', reason: 'limit', ts: iso(nowMs) });
      }
    } catch (err) {
      log('warn', MODULE, `bus-ingest: limit notices failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 4. Flush the outbox.
    const keep: OutboxEntry[] = [];
    const baseMs = receiptBackoffBaseMs();
    for (const entry of outbox) {
      if (nowMs - Date.parse(entry.createdAt) > BUS_RECEIPT_TTL_MS) {
        await appendLedger({ id: entry.receipt.re, dir: 'in', peer: entry.peer, state: 'failed', reason: 'receipt-expired', ts: iso(nowMs) }).catch(() => {});
        continue;
      }
      if (Date.parse(entry.nextAt) > nowMs) {
        keep.push(entry);
        continue;
      }
      const target = peers.find((p) => p.name === entry.peer);
      let ok = false;
      if (target && target.transport === 'local') {
        // A profile peer on this machine: the same local drop the send path
        // uses, into the peer install's own spool. No ssh is involved.
        const res = await deliverToLocalSpool(target.paHome ?? '', self.name, entry.receipt.id, JSON.stringify(entry.receipt));
        ok = res.ok;
      } else if (target?.route) {
        const res = await deliverToMachineSpool(sshTarget(target.route), entry.receipt.id, JSON.stringify(entry.receipt), {
          deps: { sshRunFn: deps?.sshRunFn },
        });
        ok = res.ok;
      }
      if (ok) {
        await updateHealth(entry.peer, nowMs, 'ok');
        detail.sent++;
        continue;
      }
      await updateHealth(entry.peer, nowMs, 'fail', 'transport-failed');
      const attempts = entry.attempts + 1;
      keep.push({
        ...entry,
        attempts,
        nextAt: iso(nowMs + Math.min(baseMs * 2 ** (attempts - 1), RECEIPT_BACKOFF_CAP_MS)),
      });
    }
    await writeOutbox(keep);

    // 5. Link page for unconfirmed sends.
    const health = await readHealthFile();
    const stuck = new Map<string, { n: number; since: string }>();
    for (const r of foldLedger(await readLedger()).values()) {
      if (r.dir !== 'out' || r.state !== 'spooled') continue;
      if (nowMs - Date.parse(r.ts) < BUS_LINK_UNCONFIRMED_ALERT_MS) continue;
      const cur = stuck.get(r.peer);
      if (!cur) stuck.set(r.peer, { n: 1, since: r.ts });
      else {
        cur.n++;
        if (Date.parse(r.ts) < Date.parse(cur.since)) cur.since = r.ts;
      }
    }
    const notify = deps?.notifyFn ?? notifyUser;
    for (const [peerName, s] of stuck) {
      try {
        await notify(
          PAGE_LINK_SUBJECT,
          [`Computer: ${peerName}`, `Unconfirmed: ${s.n} message(s) sent since ${s.since}`, `Last error: ${health[peerName]?.lastError ?? 'none'}`].join('\n'),
          { dedupKey: `bus-link:${peerName}`, dedupWindowMs: PAGE_LINK_DEDUP_MS, severity: 'warn' },
        );
      } catch (err) {
        log('warn', MODULE, `bus-ingest: link page failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const touched = detail.accepted + detail.refused + detail.duplicates + detail.receipts + detail.consumed + detail.sent;
    return { touched, detail };
  } finally {
    await release().catch(() => {});
  }
}

/** Called by bus-prune when an envelope that came from the other computer
 *  expires unread: record `expired` and queue the receipt. */
export async function recordInboundExpired(env: BusEnvelope): Promise<void> {
  const origin = env.origin;
  if (!origin || typeof origin.machine !== 'string' || !BUS_ID_RE.test(env.id)) return;
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireIngestLock();
  } catch {
    log('warn', MODULE, `bus-ingest: could not lock to record the expiry of ${env.id}`);
    return;
  }
  try {
    const nowMs = Date.now();
    const rec = foldLedger(await readLedger()).get(`in:${env.id}`);
    if (rec && (rec.state === 'consumed' || rec.state === 'expired')) return;
    await appendLedger({ id: env.id, dir: 'in', peer: origin.machine, state: 'expired', reason: null, ts: iso(nowMs) });
    const topo = await topology();
    if (!topo.self || topo.self.profile === undefined) return;
    const outbox = await readOutbox();
    queueReceipt(outbox, origin.machine, makeReceipt(topo.self, env.id, 'expired', null, null, nowMs), nowMs);
    await writeOutbox(outbox);
  } finally {
    await release().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Receiver install

const FORCED_COMMAND_OPTIONS = 'no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding,restrict';

function defaultGitUsrBin(): string | undefined {
  try {
    const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    if (!execPath) return undefined;
    return `${win32.dirname(win32.dirname(win32.dirname(execPath)))}\\usr\\bin`;
  } catch {
    return undefined;
  }
}

export async function installBusReceiver(opts: {
  repoRoot: string;
  paHomeDir?: string;
  dryRun?: boolean;
  platform?: NodeJS.Platform;
  gitUsrBinFn?: () => string | undefined;
}): Promise<{
  receiverPath: string;
  sha256: string;
  wrappers: Array<{ peer: string; path: string }>;
  forcedCommands: Array<{ peer: string; command: string }>;
}> {
  const platform = opts.platform ?? process.platform;
  const home = opts.paHomeDir ?? paHome();
  const src = await readFile(join(opts.repoRoot, 'pa', 'scripts', 'bus-receiver.sh'));
  const sha256 = createHash('sha256').update(src).digest('hex');
  const receiverPath = join(home, 'bus', 'bin', 'bus-receiver.sh');

  // The machine list is read from the target home (paHome() reads PA_HOME).
  const savedHome = process.env.PA_HOME;
  let list: BusMachineEntry[];
  try {
    if (opts.paHomeDir !== undefined) process.env.PA_HOME = opts.paHomeDir;
    list = await readMachineList();
  } finally {
    if (savedHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = savedHome;
  }
  const peers = list.filter((e) => !e.self).map((e) => e.name);
  const spoolOf = (peer: string): string => join(home, 'bus', 'spool', peer);

  const wrappers: Array<{ peer: string; path: string }> = [];
  const forcedCommands: Array<{ peer: string; command: string }> = [];
  const pending: Array<{ path: string; text: string }> = [];

  if (platform === 'win32') {
    const usrBin = (opts.gitUsrBinFn ?? defaultGitUsrBin)();
    if (!usrBin || !existsSync(join(usrBin, 'sh.exe'))) {
      throw new Error('bus receiver install: sh.exe was not found under the Git usr\\bin directory (is Git for Windows installed?) — refusing');
    }
    const template = (await readFile(join(opts.repoRoot, 'pa', 'scripts', 'bus-receiver.cmd.template'), 'utf8')).replace(/\r\n/g, '\n');
    for (const peer of peers) {
      const path = join(home, 'bus', 'bin', `bus-receiver-${peer}.cmd`);
      const text = template
        .split('@GIT_USR_BIN@').join(usrBin)
        .split('@RECEIVER_SH@').join(receiverPath.replace(/\\/g, '/'))
        .split('@SPOOL_DIR@').join(spoolOf(peer).replace(/\\/g, '/'))
        .replace(/\n/g, '\r\n');
      pending.push({ path, text });
      wrappers.push({ peer, path });
      forcedCommands.push({ peer, command: `command="${path}",${FORCED_COMMAND_OPTIONS}` });
    }
  } else {
    for (const peer of peers) {
      forcedCommands.push({ peer, command: `command="/bin/sh ${receiverPath} ${spoolOf(peer)}",${FORCED_COMMAND_OPTIONS}` });
    }
  }

  if (!opts.dryRun) {
    await mkdir(join(home, 'bus', 'bin'), { recursive: true });
    await writeFile(receiverPath, src);
    await chmod(receiverPath, 0o755);
    for (const w of pending) await writeFile(w.path, w.text, 'utf8');
  }
  return { receiverPath, sha256, wrappers, forcedCommands };
}
