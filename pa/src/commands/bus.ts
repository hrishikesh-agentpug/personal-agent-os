import {
  deliverBusMessage,
  resolveSessionBusAddress,
  listBusMessages,
  markBusRead,
  popBusMessage,
  peekBusMessage,
  touchBusCursor,
  readBusCursor,
  readBusRegistry,
  registerBusAddress,
  detectBusProvider,
  sessionTermKey,
  unseenBusMessages,
  busDir,
  validateAddress,
  resolveLiveFanoutTargets,
  BUS_CURSOR_FRESH_MS,
  BUS_MESSAGE_CLASSES,
  type BusEnvelope,
  type BusMessageClass,
} from '../lib/bus-queue.js';
import { parseBusAddress, busAddressKind, BUS_XM_KINDS } from '../lib/bus-addresses.js';
import {
  selfMachine,
  senderProfile,
  busLedgerPath,
  readMachineList,
  type BusMachineEntry,
} from '../lib/bus-machines.js';
import { busLedgerLine, foldLedger, appendLedger, type BusLedgerLine } from '../lib/bus-acks.js';
import { sendCrossMachine, readLinkHealth, installBusReceiver } from '../lib/bus-ingest.js';
import { deliverToLocalSpool } from '../lib/bus-deliver.js';
import { BUS_XM_MAX_BODY_CHARS, BUS_XM_MAX_BYTES } from '../lib/bus-fence.js';
import { redactSecrets } from '../lib/redact.js';
import { installBusHooks, busHooksStatus } from '../lib/provision.js';
import { repoRootFromModule } from '../lib/git-root.js';
import { isProcessAlive } from '../worker-pids.js';
import { createHash, randomBytes } from 'node:crypto';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExecFn } from '../process-tree.js';

const POLL_INTERVAL_MS = 2000;
const DEFAULT_WAIT_TIMEOUT_S = 60;
/** `pa bus watch` poll fallback cadence — the fs.watch arm is only latency;
 *  this poll is the correctness path (R7) and keeps the cursor fresh inside
 *  BUS_CURSOR_FRESH_MS so fan-out keeps delivering to the waiting session. */
const WATCH_POLL_INTERVAL_MS = 30_000;
const DEFAULT_WATCH_TIMEOUT_S = 1800;

const BUS_USAGE =
  'Usage: pa bus send <to> --from <addr> --body <text> [--reply-to <id>] [--class <c>]\n' +
  '         <to> may be <machine>/<address>: a message for another computer waits for its receipt (up to 150 s)\n' +
  '       pa bus inbox <address> [--peek | --consume] [--as <reader-addr>]\n' +
  '       pa bus list <address>\n' +
  '       pa bus wait <address> [--timeout <seconds>]\n' +
  '       pa bus watch <address> [--timeout <seconds>]\n' +
  '       pa bus register <address> --capabilities <csv> [--worker <name>]\n' +
  '       pa bus registry\n' +
  '       pa bus status [<id>]\n' +
  '       pa bus hooks <install [--worker-config <dir>]... [--dry-run] | status>\n' +
  '       pa bus receiver install [--dry-run]\n' +
  '       pa bus whoami [--provider <name>] [--repo <name>]\n' +
  'Protocol: pa/docs/bus.md';

const SEND_USAGE = 'Usage: pa bus send <to> --from <addr> --body <text> [--reply-to <id>] [--class <c>]';
const INBOX_USAGE = 'Usage: pa bus inbox <address> [--peek | --consume] [--as <reader-addr>]';
const LIST_USAGE = 'Usage: pa bus list <address>';
const WAIT_USAGE = 'Usage: pa bus wait <address> [--timeout <seconds>]';
const WATCH_USAGE = 'Usage: pa bus watch <address> [--timeout <seconds>]';
const REGISTER_USAGE = 'Usage: pa bus register <address> --capabilities <csv> [--worker <name>] [--session-id <id>] [--pid <n>]';
const WHOAMI_USAGE = 'Usage: pa bus whoami [--provider <name>] [--repo <name>] [--session-key <key>]';

function formatBody(body: unknown): string {
  return typeof body === 'string' ? body : JSON.stringify(body);
}

function printEnvelope(e: BusEnvelope): void {
  const receipts = e.readBy?.length ? `  read-by=${e.readBy.join(',')}` : '';
  const label = e.origin ? `  [from machine ${e.origin.machine}, profile ${e.origin.profile}]` : '';
  console.log(`${e.id}  from=${e.from}${label}  ${formatBody(e.body)}${e.consumed ? '  (consumed)' : ''}${receipts}`);
}

/** True when nothing is positioned to read `to` right now (the "nobody is
 *  reading" warning rule, SPEC §5 P8). Never for a conversation, a lane or
 *  `pa:bus`: those have their own delivery door. */
async function nobodyReading(to: string): Promise<boolean> {
  if (to === 'pa:bus') return false;
  const kind = busAddressKind(to);
  if (kind === 'conversation' || kind === 'lane') return false;
  const registry = await readBusRegistry();
  const row = registry[to];
  if (kind === 'session') {
    if (!row) return true;
    if (typeof row.pid === 'number' && isProcessAlive(row.pid)) return false;
    const cursor = await readBusCursor(to);
    const at = cursor?.last_event_at ? Date.parse(cursor.last_event_at) : NaN;
    return !(Number.isFinite(at) && Date.now() - at < BUS_CURSOR_FRESH_MS);
  }
  if (kind === 'mailbox') {
    if (row?.capabilities.includes('spawn')) return false;
    return (await resolveLiveFanoutTargets(undefined, to, registry)).length === 0;
  }
  return !row;
}

function peerContentHash(to: string, body: unknown, replyTo: string | null): string {
  return createHash('sha256').update(`${to}|${JSON.stringify(body)}|${replyTo}`).digest('hex').slice(0, 16);
}

function failPeerSend(code: string, detail: string, to: string): number {
  console.error(`pa bus send: ${code}: ${detail}`.trimEnd());
  console.error(`  target: ${to}`);
  return 1;
}

/**
 * D2 (2026-12-06): send to a PROFILE PEER on this machine over local transport.
 * A machine-list entry with `transport: "local"` + `paHome` is a plain
 * directory route, so no ssh is involved. The sender checks are the ssh
 * path's, in the same order, with two differences: `no-route` is unreachable
 * (the parser guarantees `paHome`), and the body cap is the receiver fence's
 * 8192 characters. The wire envelope is the ssh path's envelope; it is written
 * as ONE file into `<peerPaHome>/bus/spool/<selfName>/` through a hidden temp
 * sibling and a rename, so the peer's ingest never sees a partial message
 * under its real id (deliverToLocalSpool — the receipt flush shares it). The
 * send itself stays receipt-free: the local ledger records `spooled`, and the
 * peer's ingest receipts flow back asynchronously through this install's own
 * outbox flush (`pa bus status <id>` shows the fold).
 */
async function sendPeerLocal(input: {
  to: string;
  from: string;
  body: string;
  replyTo: string | null;
  class: BusMessageClass;
  peer: BusMachineEntry;
  self: BusMachineEntry | undefined;
}): Promise<number> {
  const parsed = parseBusAddress(input.to);
  if (!parsed.ok || parsed.machine === undefined) {
    return failPeerSend('bad-address', parsed.ok ? 'the address has no machine prefix' : parsed.error, input.to);
  }
  const peerName = parsed.machine;
  const local = parsed.session;
  if (!validateAddress(local).ok || !BUS_XM_KINDS.includes(busAddressKind(local))) {
    return failPeerSend('bad-address', `"${local}" is not an address a message can cross machines to`, input.to);
  }
  if (typeof input.from !== 'string' || input.from.includes('/') || !validateAddress(input.from).ok) {
    return failPeerSend('bad-address', 'the sender address is not a valid local address', input.to);
  }
  if (typeof input.body !== 'string' || input.body.length === 0) {
    return failPeerSend('bad-address', 'the message body must be a non-empty string', input.to);
  }
  if (!input.self) return failPeerSend('no-self', 'the machine list does not name exactly one self machine', input.to);
  if (input.peer.self) return failPeerSend('bad-address', `"${peerName}" is this machine`, input.to);
  // `no-route` is unreachable for a local entry (the parser drops one without
  // paHome); the guard is defensive only.
  if (typeof input.peer.paHome !== 'string' || input.peer.paHome === '') {
    return failPeerSend('no-route', `the machine list has no local home for "${peerName}"`, input.to);
  }
  if (process.env.PA_WORKER_TENANT_ROLE === 'member') {
    return failPeerSend('member-context', 'a member context cannot send across machines', input.to);
  }
  const profile = senderProfile();
  if (!profile) return failPeerSend('missing-profile', 'this install has no profile in pa-profile.json', input.to);
  const cls = input.class;
  if (!(BUS_MESSAGE_CLASSES as readonly string[]).includes(cls) || cls !== 'coordination') {
    return failPeerSend('class-denied', 'only the coordination class crosses machines', input.to);
  }
  const id = `bus-${randomBytes(6).toString('hex')}`;
  const wireTo = `${peerName}/${local}`;
  const ts = new Date().toISOString();
  const wire = {
    id,
    from: `${input.self.name}/${input.from}`,
    to: wireTo,
    ts,
    hops: 0,
    reply_to: input.replyTo,
    body: input.body,
    hash: peerContentHash(wireTo, input.body, input.replyTo),
    sender_profile: profile,
    class: cls,
    kind: 'message' as const,
  };
  const json = JSON.stringify(wire);
  if (input.body.length > BUS_XM_MAX_BODY_CHARS || Buffer.byteLength(json, 'utf8') > BUS_XM_MAX_BYTES) {
    return failPeerSend(
      'oversize',
      `a cross-machine message is at most ${BUS_XM_MAX_BODY_CHARS} characters and ${BUS_XM_MAX_BYTES} bytes on the wire`,
      input.to,
    );
  }
  if (redactSecrets(input.body) !== input.body) {
    return failPeerSend('secret-pattern', 'the body matches a secret pattern', input.to);
  }
  const dropped = await deliverToLocalSpool(input.peer.paHome, input.self.name, id, json);
  if (!dropped.ok) {
    return failPeerSend('transport-failed', dropped.reason, input.to);
  }
  await appendLedger({ id, dir: 'out', peer: peerName, state: 'spooled', reason: null, ts, to: local, from: wire.from });
  console.log(`${id} → ${wireTo} spooled for local delivery`);
  return 0;
}

/**
 * `pa bus send <to> --from <addr> --body <text> [--reply-to <id>] [--class <c>]`
 *
 * Local: prints the envelope id (a content-hash duplicate appends " (deduped)")
 * and stamps `sender_profile` and `class`. A `<machine>/<address>` target whose
 * machine is this one is delivered locally without the prefix; any other
 * machine goes through the cross-machine link, which blocks for the peer's
 * receipt and never touches a local queue.
 */
async function busSend(args: string[]): Promise<number> {
  let to: string | undefined;
  let from: string | undefined;
  let body: string | undefined;
  let replyTo: string | undefined;
  let cls: string | undefined;
  const unknownFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--from') { from = args[++i]; continue; }
    if (arg === '--body') { body = args[++i]; continue; }
    if (arg === '--reply-to') { replyTo = args[++i]; continue; }
    if (arg === '--class') { cls = args[++i]; continue; }
    if (arg.startsWith('-')) { unknownFlags.push(arg); continue; }
    if (to === undefined) { to = arg; continue; }
  }

  if (unknownFlags.length > 0) {
    console.error(SEND_USAGE);
    console.error(`Unrecognized option(s): ${unknownFlags.join(', ')}`);
    return 1;
  }
  if (!to || !from || body === undefined) {
    console.error(SEND_USAGE);
    return 1;
  }
  if (cls !== undefined && !(BUS_MESSAGE_CLASSES as readonly string[]).includes(cls)) {
    console.error(SEND_USAGE);
    console.error(`pa bus send: --class must be one of ${BUS_MESSAGE_CLASSES.join(', ')}`);
    return 1;
  }
  const messageClass: BusMessageClass = (cls as BusMessageClass | undefined) ?? 'coordination';

  const parsed = parseBusAddress(to);
  if (!parsed.ok) {
    console.error(`pa bus send: bad-address: ${parsed.error}`);
    console.error(`  target: ${to}`);
    return 1;
  }
  let localTo = to;
  if (parsed.machine !== undefined) {
    const machine = parsed.machine;
    const self = await selfMachine();
    if (self && self.name === machine) {
      localTo = parsed.session;
    } else {
      // A profile peer on this machine: local transport, no ssh. `self` may be
      // undefined (no self machine) — the helper refuses no-self in order.
      const peer = (await readMachineList()).find((e) => e.name === machine);
      if (peer?.transport === 'local') {
        return await sendPeerLocal({
          to,
          from,
          body,
          replyTo: replyTo ?? null,
          class: messageClass,
          peer,
          self,
        });
      }
      const result = await sendCrossMachine({ to, from, body, replyTo: replyTo ?? null, class: messageClass });
      if (result.ok) {
        console.log(`${result.id} → ${to} accepted at ${result.acceptedAt ?? new Date().toISOString()}`);
        return 0;
      }
      const code = result.code === 'refused' ? `refused (${result.refusal ?? 'no code'})` : (result.code ?? 'transport-failed');
      console.error(`pa bus send: ${code}: ${result.detail ?? ''}`.trimEnd());
      console.error(`  target: ${to}`);
      return 1;
    }
  }

  // deliverBusMessage fans a bare provider@repo target out to every LIVE
  // discriminated child (<base>#<n> with a fresh cursor); with no live
  // children it queues at the base address.
  const profile = senderProfile();
  const result = await deliverBusMessage({
    from,
    to: localTo,
    body,
    reply_to: replyTo ?? null,
    class: messageClass,
    ...(profile ? { sender_profile: profile } : {}),
  });
  if (result.delivered?.length) {
    console.log(`${result.id} → ${result.delivered.join(', ')}`);
  } else {
    console.log(result.deduped ? `${result.id} (deduped)` : result.id);
  }
  if (await nobodyReading(localTo)) {
    console.error(
      `pa bus send: warning: nobody is reading ${localTo} right now; the message waits there and expires unread after 24 hours.`
    );
  }
  return 0;
}

/**
 * `pa bus inbox <address> [--peek | --consume] [--as <reader-addr>]` —
 * read the next message for an address; touches the cursor. Prints the
 * envelope or '(empty)' when nothing is unread.
 *
 * Default is a SOFT read: the oldest envelope without the caller's address
 * in `readBy` is returned and the caller is added to its receipts — the
 * message stays queued for every other consumer and for the queue's owner
 * when the reader is foreign (accidental-read resilience). `--as` overrides
 * the reader identity (default: this session's resolved bus address).
 * `--peek` returns the oldest envelope without marking anything.
 * `--consume` is the legacy destructive pop — the envelope is removed.
 * The cursor is touched either way so the drain's liveness check sees the
 * inbox read.
 */
async function busInbox(args: string[], execFn?: ExecFn): Promise<number> {
  let address: string | undefined;
  let mode: 'read' | 'peek' | 'consume' = 'read';
  let reader: string | undefined;
  const unknownFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--peek') { mode = 'peek'; continue; }
    if (arg === '--consume') { mode = 'consume'; continue; }
    if (arg === '--as') { reader = args[++i]; continue; }
    if (arg.startsWith('-')) { unknownFlags.push(arg); continue; }
    if (address === undefined) { address = arg; continue; }
  }

  if (unknownFlags.length > 0) {
    console.error(INBOX_USAGE);
    console.error(`Unrecognized option(s): ${unknownFlags.join(', ')}`);
    return 1;
  }
  if (!address) {
    console.error(INBOX_USAGE);
    return 1;
  }

  let envelope: BusEnvelope | null;
  let alreadyRead = 0;
  if (mode === 'consume') {
    envelope = await popBusMessage(address);
  } else if (mode === 'peek') {
    envelope = await peekBusMessage(address);
  } else {
    const ident = await resolveSessionBusAddress({ execFn });
    reader = reader ?? ident.address;
    // AI-272 owner-stamp guard: a tool shell running `pa bus inbox <own-addr>`
    // resolves through the MSYS-shim exec boundary to a per-invocation address,
    // so its receipts never land on the address the hooks announce. When the
    // requested mailbox is REGISTERED to a pid that is this process's own host
    // or ancestor, the caller is demonstrably a descendant OF that session —
    // stamp the owner address so the session's reads count for itself. `--as`
    // stays the explicit override; a foreign (non-ancestor) mailbox stamps the
    // caller's own resolved identity.
    if (reader === ident.address) {
      const entry = (await readBusRegistry())[address];
      const ownerPid = typeof entry?.pid === 'number' ? entry.pid : undefined;
      if (ownerPid !== undefined && ownerPid !== ident.pid) {
        const { getAncestorPids } = await import('../process-tree.js');
        const ancestors = await getAncestorPids(process.ppid, execFn).catch(() => [] as number[]);
        if (ancestors.includes(ownerPid)) reader = address;
      } else if (ownerPid !== undefined && ownerPid === ident.pid) {
        reader = address;
      }
    }
    const envelopes = await listBusMessages(address);
    envelope = envelopes.find((e) => !(e.readBy ?? []).includes(reader!)) ?? null;
    alreadyRead = envelopes.length - (envelope ? 1 : 0);
    if (envelope) envelope = await markBusRead(address, envelope.id, reader);
  }
  await touchBusCursor(address, 'inbox', process.pid);
  if (!envelope) {
    console.log(alreadyRead > 0
      ? `(empty — ${alreadyRead} already read by you; 'pa bus list ${address}' shows all)`
      : '(empty)');
    return 0;
  }
  printEnvelope(envelope);
  const others = (envelope.readBy ?? []).filter((r) => r !== reader);
  if (mode === 'read' && others.length > 0) {
    console.log(`  also read by: ${others.join(', ')}`);
  }
  return 0;
}

/** `pa bus list <address>` — every queued envelope, oldest first (no consume). */
async function busList(args: string[]): Promise<number> {
  let address: string | undefined;
  const unknownFlags: string[] = [];

  for (const arg of args) {
    if (arg.startsWith('-')) { unknownFlags.push(arg); continue; }
    if (address === undefined) { address = arg; continue; }
  }

  if (unknownFlags.length > 0) {
    console.error(LIST_USAGE);
    console.error(`Unrecognized option(s): ${unknownFlags.join(', ')}`);
    return 1;
  }
  if (!address) {
    console.error(LIST_USAGE);
    return 1;
  }

  const envelopes = await listBusMessages(address);
  if (envelopes.length === 0) {
    console.log('(empty)');
    return 0;
  }
  for (const e of envelopes) printEnvelope(e);
  return 0;
}

/**
 * `pa bus wait <address> [--timeout <seconds>]` — poll until an envelope
 * newer than the cursor's last_event_at arrives (default 60s). Non-destructive:
 * the message stays for `pa bus inbox`. Exit 1 on timeout. A non-numeric
 * --timeout behaves as if it were never given (same NaN-guard as
 * `pa claim --wait`). Uses the cursor's last_event_at to filter to messages
 * that arrived AFTER the last inbox/wait/spawn — not the never-set `consumed`
 * field.
 */
async function busWait(args: string[]): Promise<number> {
  let address: string | undefined;
  let timeoutSeconds: number | undefined;
  const unknownFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--timeout') { timeoutSeconds = Number(args[++i]); continue; }
    if (arg.startsWith('-')) { unknownFlags.push(arg); continue; }
    if (address === undefined) { address = arg; continue; }
  }

  if (unknownFlags.length > 0) {
    console.error(WAIT_USAGE);
    console.error(`Unrecognized option(s): ${unknownFlags.join(', ')}`);
    return 1;
  }
  if (!address) {
    console.error(WAIT_USAGE);
    return 1;
  }

  const timeout = timeoutSeconds !== undefined && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
    ? timeoutSeconds
    : DEFAULT_WAIT_TIMEOUT_S;
  const deadline = Date.now() + timeout * 1000;
  const cursor = await readBusCursor(address);
  const sinceTs = cursor?.last_event_at ?? new Date(0).toISOString();

  for (;;) {
    const fresh = (await listBusMessages(address)).filter((e) => e.ts > sinceTs);
    if (fresh.length > 0) {
      for (const e of fresh) printEnvelope(e);
      return 0;
    }
    if (Date.now() >= deadline) {
      console.error(`pa bus wait: no message for ${address} within ${timeout}s`);
      return 1;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/**
 * `pa bus watch <address> [--timeout <seconds>]` — the waiting-orchestrator
 * wake (bus-delivery wave, 2026-09-26). Sweeps `unseenBusMessages` (the ONE
 * unseen-mail definition, shared with the Stop-hook arm and the bus-deliver
 * daemon); exit 0 + `UNREAD` lines when mail exists, otherwise wait: fs.watch
 * on the queues DIR wakes a sweep when THIS address's queue file changes,
 * with a 30 s poll fallback that also re-touches the `wait` cursor so fan-out
 * keeps delivering to the waiting session and the drain keeps skipping it.
 * Deadline (--timeout seconds, default 1800; `--timeout 0` = no deadline)
 * prints a HEARTBEAT line to stdout and exits 1 — the waiting model re-arms.
 * NEVER stamps readBy/delivered and NEVER consumes — reading is
 * `pa bus inbox`'s job; the wake output carries id/from/ts only, never body
 * or receipt fields, so the signal carries zero attacker-controlled text.
 * Watch your OWN registered discriminated address: the bare base mailbox is
 * the OFFLINE mailbox (live fan-out never writes it — bus-queue fan-out).
 */
async function busWatch(args: string[]): Promise<number> {
  let address: string | undefined;
  let timeoutSeconds: number | undefined;
  const unknownFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--timeout') { timeoutSeconds = Number(args[++i]); continue; }
    if (arg.startsWith('-')) { unknownFlags.push(arg); continue; }
    if (address === undefined) { address = arg; continue; }
  }

  if (unknownFlags.length > 0) {
    console.error(WATCH_USAGE);
    console.error(`Unrecognized option(s): ${unknownFlags.join(', ')}`);
    return 1;
  }
  if (!address || !validateAddress(address).ok) {
    console.error(WATCH_USAGE);
    return 1;
  }

  // finite > 0 ⇒ seconds; 0 ⇒ no deadline; ANYTHING else (absent, non-numeric,
  // non-finite, negative) ⇒ default 1800 — no gap cases.
  let timeoutS: number;
  if (timeoutSeconds !== undefined && Number.isFinite(timeoutSeconds)) {
    timeoutS = timeoutSeconds > 0 ? timeoutSeconds : timeoutSeconds === 0 ? 0 : DEFAULT_WATCH_TIMEOUT_S;
  } else {
    timeoutS = DEFAULT_WATCH_TIMEOUT_S;
  }
  const addr = address;

  // Liveness BEFORE the first sweep (C3): send fan-out and the drain's
  // live-arm check must see this waiting session immediately; the cursor pid
  // is this ephemeral process's (same precedent as MCP bus_wait) — the
  // registry row keeps the session's true pid.
  await touchBusCursor(addr, 'wait', process.pid);

  const queueFile = `${addr.replace(/:/g, '+')}.jsonl`;
  let settled = false;
  let inFlight = false;
  let pending = false;
  let watcher: ReturnType<typeof watch> | undefined;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let resolveRun: ((code: number) => void) | undefined;

  const finish = (code: number) => {
    if (settled) return;
    settled = true;
    watcher?.close();
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (pollTimer) clearTimeout(pollTimer);
    resolveRun?.(code);
  };

  // One sweep of the unseen selection; a winning sweep re-touches `wait`
  // then prints and exits 0. Coalesced: at most one sweep in flight; a
  // trailing event re-runs exactly one more.
  const sweep = async (): Promise<void> => {
    if (settled) return;
    if (inFlight) { pending = true; return; }
    inFlight = true;
    try {
      const unseen = await unseenBusMessages(addr);
      if (unseen.length > 0 && !settled) {
        await touchBusCursor(addr, 'wait', process.pid);
        if (settled) return;
        console.log(`UNREAD ${unseen.length} for ${addr}`);
        for (const e of unseen) console.log(`${e.id}  from=${e.from}  ts=${e.ts}`);
        finish(0);
        return;
      }
    } catch {
      finish(1);
      return;
    } finally {
      inFlight = false;
    }
    if (pending && !settled) {
      pending = false;
      await sweep();
    }
  };
  const sweepSafe = () => { sweep().catch(() => finish(1)); };

  // Sweep BEFORE arming the watchers: mail already on the queue exits 0
  // without waiting on fs.watch/poll at all.
  sweepSafe();

  // fs.watch on the queues DIR (the queue file may not exist yet); only a
  // change to THIS address's queue file wakes a sweep. Watcher errors are
  // swallowed — the poll fallback is the correctness path (R7).
  try {
    watcher = watch(busDir(), (eventType, filename) => {
      if (filename === queueFile) sweepSafe();
    });
    watcher.on('error', () => { /* poll fallback carries on */ });
  } catch { /* fs.watch unavailable — poll fallback carries on */ }

  const poll = () => {
    pollTimer = setTimeout(() => {
      sweepSafe();
      if (!settled) {
        touchBusCursor(addr, 'wait', process.pid).catch(() => finish(1));
      }
      if (!settled) poll();
    }, WATCH_POLL_INTERVAL_MS);
  };
  poll();

  if (timeoutS > 0) {
    deadlineTimer = setTimeout(() => {
      console.log(`HEARTBEAT ${new Date().toISOString()} ${addr} no unseen mail after ${timeoutS}s — re-arm`);
      finish(1);
    }, timeoutS * 1000);
  }

  return await new Promise<number>((resolve) => {
    resolveRun = resolve;
  });
}

/** `pa bus register <address> --capabilities <csv>` */
async function busRegister(args: string[]): Promise<number> {
  let address: string | undefined;
  let capsCsv: string | undefined;
  let worker: string | undefined;
  let sessionId: string | undefined;
  let pid: number | undefined;
  const unknownFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--capabilities') { capsCsv = args[++i]; continue; }
    if (arg === '--worker') { worker = args[++i]; continue; }
    if (arg === '--session-id') { sessionId = args[++i]; continue; }
    if (arg === '--pid') { pid = Number(args[++i]); continue; }
    if (arg.startsWith('-')) { unknownFlags.push(arg); continue; }
    if (address === undefined) { address = arg; continue; }
  }

  if (unknownFlags.length > 0) {
    console.error(REGISTER_USAGE);
    console.error(`Unrecognized option(s): ${unknownFlags.join(', ')}`);
    return 1;
  }
  if (!address || capsCsv === undefined) {
    console.error(REGISTER_USAGE);
    return 1;
  }

  const capabilities = capsCsv.split(',').map((c) => c.trim()).filter((c) => c.length > 0);
  const result = await registerBusAddress(address, {
    capabilities,
    worker,
    nativeSessionId: sessionId,
    pid: Number.isFinite(pid) ? pid : undefined,
  });
  console.log(
    result.discriminator !== undefined
      ? `Registered ${result.address} (discriminator #${result.discriminator})`
      : `Registered ${result.address}`
  );
  return 0;
}

/** `pa bus registry` — the address registry, one line per entry. */
async function busRegistry(): Promise<number> {
  const registry = await readBusRegistry();
  const entries = Object.entries(registry);
  if (entries.length === 0) {
    console.log('(none)');
    return 0;
  }
  for (const [address, entry] of entries) {
    const worker = entry.worker ? `  worker=${entry.worker}` : '';
    console.log(`${address}  capabilities=[${entry.capabilities.join(', ')}]${worker}`);
  }
  return 0;
}

/**
 * `pa bus whoami [--provider <name>] [--repo <name>] [--session-key <key>]`
 * — prints this session's bus address via resolveSessionBusAddress():
 * PA_BUS_ADDRESS pin → --session-key/PA_BUS_SESSION/PA_SESSION → registered
 * ancestor match → `base#<ppid>` per-invocation fallback. The registry match
 * is what makes a bare `pa bus whoami` in a session shell resolve to the
 * SAME address the session's hooks registered. Pass a stable --session-key
 * (e.g. the `pa claim --session` label) when the result must survive across
 * calls.
 *
 * Defect 5 fix: whoami now performs idempotent registration when the resolved
 * address isn't already in the registry, so hookless CLIs (codex/kilo/agy)
 * become visible to fan-out. Re-running whoami updates nothing but the cursor's
 * lastSeen — no new row, no discriminator, and a dead-pid row at a different
 * address is never touched.
 */
async function busWhoami(args: string[], execFn?: ExecFn): Promise<number> {
  let provider: string | undefined;
  let repo: string | undefined;
  let sessionKey: string | undefined;
  const unknownFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--provider') { provider = args[++i]; continue; }
    if (arg === '--repo') { repo = args[++i]; continue; }
    if (arg === '--session-key') { sessionKey = args[++i]; continue; }
    if (arg.startsWith('-')) { unknownFlags.push(arg); continue; }
  }

  if (unknownFlags.length > 0) {
    console.error(WHOAMI_USAGE);
    console.error(`Unrecognized option(s): ${unknownFlags.join(', ')}`);
    return 1;
  }

  const ident = await resolveSessionBusAddress({ provider, repo, sessionKey, execFn });
  const resolvedProvider = provider ?? detectBusProvider();

  // Defect 5 — `pa bus whoami` resolves but never registers: hookless CLIs
  // stay invisible to fan-out. Register idempotently — a new session gains a
  // registry row with the same field shape the hooks write; re-running whoami
  // updates nothing but the cursor's lastSeen (no new row, no discriminator),
  // and a dead-pid row at a DIFFERENT address is never touched.
  const registry = await readBusRegistry();
  if (!registry[ident.address]) {
    await registerBusAddress(ident.address, {
      capabilities: ['whoami'],
      worker: resolvedProvider,
      nativeSessionId: sessionKey,
      pid: ident.pid,
      termKey: sessionTermKey(),
    });
  }
  // Always advance the cursor so the session appears live for fan-out.
  await touchBusCursor(ident.address, 'whoami', process.pid);

  console.log(ident.address);
  return 0;
}

const dash = (v: string | null | undefined): string => (v === null || v === undefined || v === '' ? '-' : v);

/**
 * `pa bus status [<id>]` — the cross-machine mail ledger (§3.5, JSON lines in
 * <PA_HOME>/bus/ledger.jsonl, newest record first) and the per-peer link health.
 * With an id it prints every ledger line for that id in time order. Lines that
 * are not JSON (a pre-cutover ack ledger) are listed as they are, never parsed.
 */
async function readRawLedgerLines(): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(busLedgerPath(), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

async function busStatus(args: string[]): Promise<number> {
  const id = args.find((a) => !a.startsWith('-'));
  const lines: BusLedgerLine[] = [];
  const legacy: string[] = [];
  for (const raw of await readRawLedgerLines()) {
    let obj: unknown;
    try { obj = JSON.parse(raw); } catch { legacy.push(raw); continue; }
    const o = obj as Partial<BusLedgerLine> | null;
    if (o && typeof o === 'object' && typeof o.id === 'string' && typeof o.ts === 'string' && (o.dir === 'out' || o.dir === 'in') && typeof o.peer === 'string' && typeof o.state === 'string') {
      lines.push({ ...(o as BusLedgerLine), reason: typeof o.reason === 'string' ? o.reason : null });
    } else {
      legacy.push(raw);
    }
  }

  if (id !== undefined) {
    const mine = lines
      .map((l, i) => ({ l, i }))
      .filter((x) => x.l.id === id)
      .sort((x, y) => Date.parse(x.l.ts) - Date.parse(y.l.ts) || x.i - y.i);
    if (mine.length === 0) {
      console.log(`(no cross-machine mail with id ${id})`);
      return 0;
    }
    for (const { l } of mine) console.log(busLedgerLine(l));
    return 0;
  }

  const records = [...foldLedger(lines).values()].sort((x, y) => Date.parse(y.ts) - Date.parse(x.ts));
  const health = await readLinkHealth();
  const peers = Object.keys(health).sort();
  if (records.length === 0 && peers.length === 0 && legacy.length === 0) {
    console.log('(no cross-machine mail)');
    return 0;
  }
  console.log('cross-machine mail (newest first):');
  for (const r of records) {
    console.log(`${r.id}  ${r.dir}  ${r.peer}  ${r.state}  ${dash(r.reason)}  ${r.ts}  ${dash(r.to ?? r.deliveredTo)}`);
  }
  if (peers.length > 0) {
    console.log('links:');
    for (const peer of peers) {
      const h = (health[peer] ?? {}) as Record<string, unknown>;
      const str = (v: unknown, none: string) => (typeof v === 'string' && v !== '' ? v : none);
      const failures = typeof h.consecutiveFailures === 'number' ? h.consecutiveFailures : 0;
      console.log(
        `${peer}  last ok ${str(h.lastOkAt, 'never')}  last error ${str(h.lastError, 'none')}  failures ${failures}  last receipt ${str(h.lastReceiptAt, 'never')}`
      );
    }
  }
  if (legacy.length > 0) {
    console.log('unparsed ledger lines:');
    for (const raw of legacy) {
      const parts = raw.split(/\s+/);
      console.log(parts.length >= 2 ? `${parts[0]} ${parts[1]} ${parts.length > 2 ? parts.slice(2).join(' ') : '-'}` : raw);
    }
  }
  return 0;
}

/** `pa bus hooks <install [--worker-config <dir>]... [--dry-run] | status>` */
async function busHooks(args: string[]): Promise<number> {
  const action = args[0];
  const HOOKS_USAGE = 'Usage: pa bus hooks install [--worker-config <dir>]... [--dry-run]\n       pa bus hooks status [--worker-config <dir>]...';
  if (action !== 'install' && action !== 'status') {
    console.error(HOOKS_USAGE);
    return 1;
  }
  const workerDirs: string[] = [];
  let dryRun = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--worker-config') {
      const dir = args[++i];
      if (!dir) { console.error(HOOKS_USAGE); return 1; }
      workerDirs.push(dir);
      continue;
    }
    if (arg === '--dry-run' && action === 'install') { dryRun = true; continue; }
    console.error(HOOKS_USAGE);
    console.error(`Unrecognized option: ${arg}`);
    return 1;
  }
  const repoRoot = await repoRootFromModule(__filename);
  const settingsPaths = [join(homedir(), '.claude', 'settings.json'), ...workerDirs.map((d) => join(d, 'settings.json'))];
  if (action === 'install') {
    const r = await installBusHooks({ repoRoot, settingsPaths, dryRun });
    console.log(`${dryRun ? '[dry-run] ' : ''}launcher ${r.launcherPath}${r.launcherChanged ? ' (updated)' : ' (unchanged)'}`);
    console.log(`${dryRun ? '[dry-run] ' : ''}record ${r.recordPath}`);
    for (const s of r.settings) {
      console.log(`${s.path}: added [${s.added.join(', ')}], removed ${s.removedLegacy} legacy hook(s)${s.backup ? `, backup ${s.backup}` : ''}`);
    }
    return 0;
  }
  const st = await busHooksStatus({
    repoRoot,
    settingsPaths,
    projectSettingsPath: join(repoRoot, '.claude', 'settings.json'),
  });
  console.log(`record ${st.recordOk ? 'ok' : 'MISSING or stale'}; launcher ${st.launcherMatches ? 'matches the checkout' : 'DIFFERS or is absent'}`);
  for (const s of st.settings) {
    console.log(`${s.path}: present [${s.present.join(', ')}] missing [${s.missing.join(', ')}] legacy ${s.legacy}`);
  }
  console.log(`project duplicates: ${st.projectDuplicates.length > 0 ? st.projectDuplicates.join(', ') : 'none'}`);
  return 0;
}

/** `pa bus receiver install [--dry-run]` — install the receiver and print the
 *  forced-command line for each peer's authorized_keys entry. */
async function busReceiver(args: string[]): Promise<number> {
  const RECEIVER_USAGE = 'Usage: pa bus receiver install [--dry-run]';
  if (args[0] !== 'install') {
    console.error(RECEIVER_USAGE);
    return 1;
  }
  let dryRun = false;
  for (const arg of args.slice(1)) {
    if (arg === '--dry-run') { dryRun = true; continue; }
    console.error(RECEIVER_USAGE);
    console.error(`Unrecognized option: ${arg}`);
    return 1;
  }
  const r = await installBusReceiver({ repoRoot: await repoRootFromModule(__filename), dryRun });
  const tag = dryRun ? '[dry-run] ' : '';
  console.log(`${tag}receiver ${r.receiverPath} (sha256 ${r.sha256})`);
  for (const w of r.wrappers) console.log(`${tag}wrapper ${w.peer} ${w.path}`);
  for (const f of r.forcedCommands) console.log(`forced-command ${f.peer} ${f.command}`);
  return 0;
}

/** `pa bus <send|inbox|list|wait|watch|register|registry|status|hooks|receiver|whoami>` — agent-bus CLI.
 *  `opts.execFn` is a test seam forwarded into session-host resolution (the
 *  ancestor walk + termKey liveness snapshot) so tests can pose a canned
 *  process table without touching WMI. */
export async function busCommand(args: string[], opts?: { execFn?: ExecFn }): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);

  if (sub === '--help' || sub === '-h') {
    console.log(BUS_USAGE);
    return 0;
  }
  if (sub === undefined) {
    console.error(BUS_USAGE);
    return 1;
  }

  try {
    switch (sub) {
      case 'send':
        return await busSend(rest);
      case 'inbox':
        return await busInbox(rest, opts?.execFn);
      case 'list':
        return await busList(rest);
      case 'wait':
        return await busWait(rest);
      case 'watch':
        return await busWatch(rest);
      case 'register':
        return await busRegister(rest);
      case 'registry':
        return await busRegistry();
      case 'status':
        return await busStatus(rest);
      case 'hooks':
        return await busHooks(rest);
      case 'receiver':
        return await busReceiver(rest);
      case 'whoami':
        return await busWhoami(rest, opts?.execFn);
      default:
        console.error(`Unknown bus subcommand: ${sub}`);
        console.error(BUS_USAGE);
        return 1;
    }
  } catch (err: any) {
    console.error(`pa bus ${sub}: ${err.message}`);
    return 1;
  }
}
