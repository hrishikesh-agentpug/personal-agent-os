// The machine list (version 2) and the cross-machine state paths under
// <PA_HOME>/bus/ (SPEC §3.4, §3.5; PLAN §4). The list names every machine the
// bus may talk to, its profile (personal|work), which one is THIS machine, and
// how to reach each peer over ssh. FAIL-CLOSED: an absent, unparsable or
// wrong-version file reads as an EMPTY list, an invalid entry is dropped, and
// zero or several `self` entries mean no self — every cross-machine send then
// refuses. An unknown world must never widen what delivers.
//
// The legacy v1 file is a JSON array of machine names; it still reads, as
// names only (no profile, route or self).
//
// The ledger path is defined here once: bus-acks.ts (the writer) resolves it
// through busLedgerPath().
import { readFileSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { paHome } from '../paths.js';
import { BUS_MACHINE_RE } from './bus-addresses.js';
import { isValidBusSenderProfile, type BusSenderProfile } from './bus-queue.js';
import { readProfileBlockSync } from './profiles.js';

/** Cross-machine bus state dir — deliberately NOT busDir() (queues live in
 *  <PA_HOME>/queues); <PA_HOME>/bus holds the machine list, ledger, spool,
 *  quarantine, outbox and link health. */
export function busStateDir(): string {
  return join(paHome(), 'bus');
}

/** The machine list file. */
export function machinesRegistryPath(): string {
  return join(busStateDir(), 'machines.json');
}

/** `<PA_HOME>/bus/ledger.jsonl` — the one ack ledger (§3.5). */
export function busLedgerPath(): string {
  return join(busStateDir(), 'ledger.jsonl');
}

/** `<PA_HOME>/bus/spool/<peer>` — written only by the receiver; the directory
 *  name proves the peer. A peer that is not a valid machine name throws, so a
 *  crafted name can never escape the spool. */
export function busSpoolDir(peer: string): string {
  if (typeof peer !== 'string' || !BUS_MACHINE_RE.test(peer)) {
    throw new Error(`bus spool: invalid peer "${String(peer)}"`);
  }
  return join(busStateDir(), 'spool', peer);
}

export function busQuarantineDir(): string {
  return join(busStateDir(), 'quarantine');
}

export function busOutboxPath(): string {
  return join(busStateDir(), 'outbox.jsonl');
}

export function busLinkHealthPath(): string {
  return join(busStateDir(), 'link-health.json');
}

/** The launcher's record: one line, the absolute hooks directory. */
export function busHooksRecordPath(): string {
  return join(busStateDir(), 'hooks-dir');
}

/** The installed receiver copy. */
export function busReceiverInstallPath(): string {
  return join(busStateDir(), 'bin', 'bus-receiver.sh');
}

/** Expand a leading `~` or `~/` (or `~\`) to the user's home. */
export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

export interface BusMachineRoute {
  host: string;
  user?: string;
  port?: number;
  /** `~` expanded. */
  keyPath: string;
  /** `~` expanded. */
  knownHosts?: string;
}

export interface BusMachineEntry {
  name: string;
  /** Absent only for a legacy (v1) name. */
  profile?: BusSenderProfile;
  self: boolean;
  route?: BusMachineRoute;
  /** `"local"` marks a PROFILE PEER on this machine: its `paHome` directory is
   *  the route, so the send writes straight into the peer's spool. Mutually
   *  exclusive with `route`. */
  transport?: 'local';
  /** The peer install's PA_HOME, `~` expanded. Required iff transport is local. */
  paHome?: string;
}

// eslint-disable-next-line no-control-regex
const BAD_TOKEN_RE = /[\s\u0000-\u001f\u007f]/;

/** A host or user value: a non-empty string without whitespace or control
 *  characters, and not starting with `-` (it would read as an ssh option). */
function isSshToken(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && !BAD_TOKEN_RE.test(v) && !v.startsWith('-');
}

function parseRoute(raw: unknown): BusMachineRoute | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isSshToken(r.host)) return null;
  if (r.user !== undefined && !isSshToken(r.user)) return null;
  if (r.port !== undefined && (typeof r.port !== 'number' || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535)) return null;
  if (typeof r.keyPath !== 'string' || r.keyPath.trim() === '') return null;
  if (r.knownHosts !== undefined && (typeof r.knownHosts !== 'string' || r.knownHosts.trim() === '')) return null;
  const route: BusMachineRoute = { host: r.host, keyPath: expandHome(r.keyPath) };
  if (r.user !== undefined) route.user = r.user as string;
  if (r.port !== undefined) route.port = r.port as number;
  if (r.knownHosts !== undefined) route.knownHosts = expandHome(r.knownHosts as string);
  return route;
}

/** A `paHome` value: the keyPath token rule — a non-empty string without
 *  whitespace or control characters (expanded later). */
function isPathToken(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && !BAD_TOKEN_RE.test(v);
}

function parseEntry(name: string, raw: unknown): BusMachineEntry | null {
  if (!BUS_MACHINE_RE.test(name)) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (!isValidBusSenderProfile(e.profile)) return null;
  if (e.self !== undefined && typeof e.self !== 'boolean') return null;
  // `transport` is optional; when present it must be the exact string "local".
  if (e.transport !== undefined && e.transport !== 'local') return null;
  // A route and a local transport are exclusive: an entry with both is invalid.
  if (e.transport === 'local' && e.route !== undefined) return null;
  const entry: BusMachineEntry = { name, profile: e.profile, self: e.self === true };
  if (e.transport === 'local') {
    if (!isPathToken(e.paHome)) return null;
    entry.transport = 'local';
    entry.paHome = expandHome(e.paHome);
  } else if (e.route !== undefined) {
    const route = parseRoute(e.route);
    if (!route) return null;
    entry.route = route;
  }
  return entry;
}

/** The validated machine list. Absent / unparsable / wrong-version ⇒ []
 *  (fail-closed). A legacy array reads as names only. Invalid entries are
 *  dropped. Never throws. */
export async function readMachineList(): Promise<BusMachineEntry[]> {
  let text: string;
  try {
    text = await readFile(machinesRegistryPath(), 'utf8');
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (Array.isArray(parsed)) {
    return parsed
      .filter((n): n is string => typeof n === 'string')
      .map((name) => ({ name, self: false }));
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const doc = parsed as Record<string, unknown>;
  if (doc.version !== 2) return [];
  const machines = doc.machines;
  if (!machines || typeof machines !== 'object' || Array.isArray(machines)) return [];
  const out: BusMachineEntry[] = [];
  for (const [name, raw] of Object.entries(machines as Record<string, unknown>)) {
    const entry = parseEntry(name, raw);
    if (entry) out.push(entry);
  }
  return out;
}

/** THIS machine: exactly one `self: true` entry; zero, or two or more, means
 *  no self (fail-closed). */
export async function selfMachine(): Promise<BusMachineEntry | undefined> {
  const selves = (await readMachineList()).filter((e) => e.self);
  return selves.length === 1 ? selves[0] : undefined;
}

/** Known machine names (v1 or v2). Never throws. */
export async function readKnownMachines(): Promise<string[]> {
  return (await readMachineList()).map((e) => e.name);
}

/** This install's profile: `profile.data_repo` of config.yaml, then
 *  `<data_repo>/pa-profile.json` `.profile`. Undefined when any step is absent
 *  or invalid. Never throws. */
export function senderProfile(): BusSenderProfile | undefined {
  try {
    const dataRepo = readProfileBlockSync()?.data_repo;
    if (!dataRepo) return undefined;
    const manifest: unknown = JSON.parse(readFileSync(join(expandHome(dataRepo), 'pa-profile.json'), 'utf8'));
    const v = (manifest as Record<string, unknown> | null)?.['profile'];
    return isValidBusSenderProfile(v) ? v : undefined;
  } catch {
    return undefined;
  }
}
