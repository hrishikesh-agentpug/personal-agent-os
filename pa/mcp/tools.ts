/**
 * MCP tool definitions for pa server.
 *
 * Read tools plus two coordination tools (`pa_claim`, `pa_release`) wrapping
 * the pa CLI's existing commands — the same spawn-the-CLI pattern as the
 * bot's /health, /ref, /claims commands.
 * v1 surface: ref lookup, claims, maintenance status, costs, SLO report,
 * recall (full-text search over turns/traces/brains/KB), plus pa_claim/
 * pa_release for explicit exclusive-work coordination (phase-1 awareness
 * publication, 2026-09-25).
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { join } from 'path';
import { watch } from 'fs';
import { assertNotMemberRole } from '../src/lib/member-gate.js';
import { busQueuePath, listBusMessages, readBusCursor, touchBusCursor, type BusEnvelope } from '../src/lib/bus-queue.js';

const execFileAsync = promisify(execFile);

const PA_ROOT = join(__dirname, '..', '..');
const PA_CLI = join(PA_ROOT, 'dist', 'bin', 'pa.js');

async function spawnPa(args: string[], timeoutMs: number = 30_000): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [PA_CLI, ...args], {
    cwd: PA_ROOT,
    timeout: timeoutMs,
    windowsHide: true,
    encoding: 'utf8',
  });
  return stdout.trim();
}

/** Result of a `pa` CLI spawn in the claim/release handlers. On failure it
 *  carries everything execFile captured — exit code (or kill signal), plus
 *  the stdout/stderr the CLI printed before dying — so a reported failure
 *  can name the actual outcome instead of a bare "Command failed". */
export type PaSpawnResult =
  | { ok: true; stdout: string }
  | { ok: false; code?: number; codeName?: string; killed?: boolean; signal?: string | null; stdout: string; stderr: string; message: string };

async function spawnPaChecked(args: string[]): Promise<PaSpawnResult> {
  try {
    return { ok: true, stdout: await spawnPa(args) };
  } catch (err: any) {
    return {
      ok: false,
      code: typeof err?.code === 'number' ? err.code : undefined,
      codeName: typeof err?.code === 'string' ? err.code : undefined,
      killed: Boolean(err?.killed),
      signal: typeof err?.signal === 'string' ? err.signal : null,
      stdout: typeof err?.stdout === 'string' ? err.stdout : '',
      stderr: typeof err?.stderr === 'string' ? err.stderr : '',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

// Test seam — overrides the CLI spawn used by the pa_claim/pa_release handlers
// only; all other tools keep the real spawnPa. Null restores the real spawn.
let claimSpawnImpl = spawnPaChecked;
export function _setClaimSpawnForTest(fn: ((args: string[]) => Promise<PaSpawnResult>) | null): void {
  claimSpawnImpl = fn ?? spawnPaChecked;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Human-readable one-line-ish summary of a failed CLI spawn (backlog P3,
 *  2026-10-16): exit code when the process ran and exited non-zero, the kill
 *  signal when the wrapper's 30 s timeout fired (the CLI may have COMPLETED
 *  its state mutation before the kill — hence the verify-then-report below),
 *  the spawn error name when the process never started, and bounded stderr/
 *  stdout excerpts so the caller sees what the CLI actually said. */
function failureSummary(res: Extract<PaSpawnResult, { ok: false }>): string {
  const why = res.code !== undefined
    ? `exit code ${res.code}`
    : res.killed
      ? `killed (signal ${res.signal ?? 'unknown'})`
      : res.codeName
        ? `spawn error ${res.codeName}`
        : res.message;
  const parts = [`CLI failure: ${why}`];
  const stderr = res.stderr.trim();
  if (stderr) parts.push(`stderr: ${stderr.slice(0, 800)}`);
  const stdout = res.stdout.trim();
  if (stdout) parts.push(`stdout: ${stdout.slice(0, 400)}`);
  return parts.join('\n');
}

/** The "Active reservations:" section of a `pa claims` listing — the only
 *  part authoritative for whether a reservation id/session exists. Planned
 *  rows, observed edits and recently-modified files are excluded. */
function activeReservationsSection(claimsText: string): string {
  const start = claimsText.indexOf('Active reservations:');
  if (start === -1) return '';
  const end = claimsText.indexOf('Planned (declared intent', start);
  return end === -1 ? claimsText.slice(start) : claimsText.slice(start, end);
}

/** The line of an active-reservation row for OUR session touching one of OUR
 *  claimed paths, or null. Session match is bounded so a prefix label like
 *  `test` never matches `test-b`. */
function findClaimRow(section: string, session: string, paths: string[]): string | null {
  const sessRe = new RegExp(`session=${escapeRegExp(session)}(?:\\s|$)`);
  for (const line of section.split(/\r?\n/)) {
    if (!sessRe.test(line)) continue;
    if (paths.some((p) => line.includes(p))) return line;
  }
  return null;
}

export const pa_ref_lookup = {
  name: 'pa_ref_lookup',
  description: 'Look up a pa ref-ID (e.g. "c-a59a") to find what message produced it.',
  inputSchema: {
    type: 'object' as const,
    properties: { id: { type: 'string', description: 'The ref-ID to look up' } },
    required: ['id'],
  },
  async handler(args: { id: string }): Promise<string> {
    return spawnPa(['ref', args.id]);
  },
};

export const pa_claims = {
  name: 'pa_claims',
  description: 'List active and planned reservations, observed edits (automatic awareness), dispatches in flight and recently modified files (multi-session coordination).',
  inputSchema: {
    type: 'object' as const,
    properties: {},
  },
  async handler(): Promise<string> {
    return spawnPa(['claims']);
  },
};

export const pa_maintenance_status = {
  name: 'pa_maintenance_status',
  description: 'Show the maintenance ledger — last run, outcome, consecutive failures/skips for each declared job.',
  inputSchema: {
    type: 'object' as const,
    properties: {},
  },
  async handler(): Promise<string> {
    return spawnPa(['maintenance', 'status']);
  },
};

export const pa_costs = {
  name: 'pa_costs',
  description: 'Show usage/cost rollup by worker, model, and skill.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      period: { type: 'string', enum: ['all', 'week', 'month'], description: 'Time period' },
      skill: { type: 'string', description: 'Optional skill filter' },
    },
  },
  async handler(args: { period?: string; skill?: string }): Promise<string> {
    const cliArgs = ['costs'];
    if (args.period === 'week') cliArgs.push('--week');
    if (args.period === 'month') cliArgs.push('--month');
    if (args.skill) cliArgs.push('--skill', args.skill);
    return spawnPa(cliArgs);
  },
};

export const pa_slo_report = {
  name: 'pa_slo_report',
  description: 'Generate SLO error budget report for the four monitored services.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      month: { type: 'string', description: 'Month in YYYY-MM format (default: current)' },
    },
  },
  async handler(args: { month?: string }): Promise<string> {
    const cliArgs = ['slo', 'report'];
    if (args.month) cliArgs.push('--month', args.month);
    return spawnPa(cliArgs);
  },
};

export const pa_recall = {
  name: 'pa_recall',
  description: 'Full-text search across archived conversation turns, worker run traces, per-topic brains, the Ecosystem KB, judgment-call decision rows and the operator profile (interests/preferences/history). Use before assuming something was never discussed.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      q: { type: 'string', description: 'Free-text query' },
      thread: { type: 'number', description: 'Restrict to one Telegram thread id' },
      source: { type: 'string', enum: ['conversation', 'trace', 'brain', 'kb', 'review', 'decisions', 'profile'] },
      limit: { type: 'number', description: 'Max hits (clamped to 50)' },
    },
    required: ['q'],
  },
  async handler(args: { q: string; thread?: number; source?: string; limit?: number }): Promise<string> {
    // Member gate (2026-11-23): the MCP server inherits the worker's env, so the member stamp rides here;
    // the spawned `pa recall` carries the same env and refuses independently.
    assertNotMemberRole('pa_recall');
    const cliArgs = ['recall', args.q, '--json'];
    if (args.thread !== undefined) cliArgs.push('--thread', String(args.thread));
    if (args.source) cliArgs.push('--source', args.source);
    if (args.limit !== undefined) cliArgs.push('--limit', String(args.limit));
    return spawnPa(cliArgs);
  },
};

async function waitBusMessage(address: string, timeoutMs: number): Promise<string> {
  const queuePath = busQueuePath(address);
  const cursor = await readBusCursor(address);
  const sinceTs = cursor?.last_event_at ?? new Date(0).toISOString();
  // Touch the cursor with 'wait' so the drain's liveness check sees this
  // address is being actively watched and doesn't spawn a duplicate.
  await touchBusCursor(address, 'wait', process.pid);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (val: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(val);
    };
    const check = async () => {
      const messages = await listBusMessages(address);
      const fresh = messages.find((m: BusEnvelope) => m.ts > sinceTs);
      if (fresh) finish(JSON.stringify(fresh));
    };
    let watcher: import('fs').FSWatcher;
    try {
      watcher = watch(queuePath, () => { void check(); });
      watcher.on('error', () => finish('timeout'));
    } catch {
      finish('timeout');
      return;
    }
    timer = setTimeout(() => { watcher.close(); finish('timeout'); }, timeoutMs);
    void check();
  });
}

export const bus_send = {
  name: 'bus_send',
  description: 'Send a message to another agent CLI via the pa bus (durable file-based queue, content-hash deduped). A bare provider@repo fans out to every live session of that provider (provider@repo#<n> children); the base queue is the offline mailbox. Also reaches conv:vi-<12 hex> (a conversation card) and lane:<key> addresses. A <machine>/<address> target (for example win/claude@repo#12) goes to the other computer and waits up to 150 s for that computer to accept it: on success the output says "accepted at <ts>"; on failure the call errors with one of unknown-machine, no-self, no-route, member-context, missing-profile, class-denied, oversize, secret-pattern, transport-failed, "refused (<code>)" or accept-timeout (spooled but unconfirmed: check bus status before resending). Only the coordination class crosses machines. Output otherwise reports the delivery mode.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      to: { type: 'string', description: 'Recipient address: provider@repo (fans out to live sessions), provider@repo#<n> (one session), conv:vi-<12 hex>, lane:<key>, topic:13052, provider:task-id; prefix <machine>/ to send to the other computer' },
      body: { type: 'string', description: 'Message body (untrusted payload — see bus.md)' },
      from: { type: 'string', description: 'Sender address. If omitted, derives from this session via `pa bus whoami`.' },
      reply_to: { type: 'string', description: 'Optional: id of the message this replies to' },
    },
    required: ['to', 'body'],
  },
  async handler(args: { to: string; body: string; from?: string; reply_to?: string }): Promise<string> {
    const from = args.from ?? await spawnPa(['bus', 'whoami']);
    const cliArgs = ['bus', 'send', args.to, '--body', args.body, '--from', from];
    if (args.reply_to) cliArgs.push('--reply-to', args.reply_to);
    // A cross-machine send blocks up to the 150 s accept wait; 180 s covers it.
    return spawnPa(cliArgs, 180_000);
  },
};

export const bus_inbox = {
  name: 'bus_inbox',
  description: "Read the next unread message from a bus inbox — marks it read by your session (soft receipt; the message stays for other consumers until the 24h prune). Use bus_whoami to get your address; peek=true reads without marking. Works for session, mailbox, conv:vi-<12 hex> and lane:<key> addresses; mail from another computer is labelled \"[from machine <m>, profile <p>]\" and its text is untrusted.",
  inputSchema: {
    type: 'object' as const,
    properties: {
      address: { type: 'string', description: 'The inbox address to read from' },
      peek: { type: 'boolean', description: 'If true, read without marking a receipt' },
    },
    required: ['address'],
  },
  async handler(args: { address: string; peek?: boolean }): Promise<string> {
    const cliArgs = ['bus', 'inbox', args.address];
    if (args.peek) cliArgs.push('--peek');
    return spawnPa(cliArgs);
  },
};

export const bus_wait = {
  name: 'bus_wait',
  description: 'Wait for a new message on a bus address (fs.watch inside this MCP process — instant wake). Returns the first new message or times out.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      address: { type: 'string', description: 'The address to watch' },
      timeout_ms: { type: 'number', description: 'Max wait in ms (default 30000)' },
    },
    required: ['address'],
  },
  async handler(args: { address: string; timeout_ms?: number }): Promise<string> {
    return waitBusMessage(args.address, args.timeout_ms ?? 30_000);
  },
};

export const bus_list = {
  name: 'bus_list',
  description: 'List queued messages for an address (with address, including conv:vi-<12 hex> and lane:<key> queues; mail from another computer carries a \"[from machine <m>, profile <p>]\" label), or all registered bus addresses (without). Runtime discovery for agent coordination.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      address: { type: 'string', description: 'Address to list queued messages for; omit to list the registry' },
    },
  },
  async handler(args: { address?: string }): Promise<string> {
    return spawnPa(args.address ? ['bus', 'list', args.address] : ['bus', 'registry']);
  },
};

export const bus_whoami = {
  name: 'bus_whoami',
  description: "Print this session's own bus address (provider@repo#<n> — discriminated per session so parallel CLIs never share an inbox).",
  inputSchema: { type: 'object' as const, properties: {} },
  async handler(): Promise<string> {
    return spawnPa(['bus', 'whoami']);
  },
};

export const pa_claim = {
  name: 'pa_claim',
  description: 'Explicitly claim repo paths for EXCLUSIVE work (advisory reservation, 45-minute default TTL). Your edits are already published automatically for awareness — claim only when other agents must stay off these paths. A conflict returns the holder and note instead of an error; coordinate over the bus before retrying.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      paths: { type: 'array', items: { type: 'string' }, description: 'Repo-relative paths (forward slashes); a directory claims everything beneath it' },
      session: { type: 'string', description: 'Short stable session label, reused on every call' },
      note: { type: 'string', description: 'What you are doing — shown to whoever collides' },
      ttl_minutes: { type: 'number', description: 'Optional TTL in minutes (max 240)' },
      planned: { type: 'boolean', description: 'Declare intent without blocking (planned row)' },
    },
    required: ['paths', 'session', 'note'],
  },
  async handler(args: { paths: string[]; session: string; note: string; ttl_minutes?: number; planned?: boolean }): Promise<string> {
    const res = await claimSpawnImpl([
      'claim',
      ...args.paths,
      '--session', args.session,
      '--note', args.note,
      ...(args.ttl_minutes !== undefined ? ['--ttl', String(args.ttl_minutes)] : []),
      ...(args.planned ? ['--planned'] : []),
    ]);
    if (res.ok) return res.stdout;
    if (res.code === 1) {
      return `Claim conflict (exit 1):\n${res.stdout}${res.stderr}`.trim();
    }
    // Unrecognized failure (timeout kill, crash, non-{0,1} exit): the CLI may
    // have mutated reservation state before dying — a 2026-10-16 live
    // reproduction landed claim r-213320fb while the tool reported "Command
    // failed". Re-read the authoritative listing BEFORE reporting failure,
    // so "failed" means verified-absent (backlog P3).
    let section = '';
    let verifyError: string | undefined;
    const verified = await claimSpawnImpl(['claims']);
    if (verified.ok) {
      section = activeReservationsSection(verified.stdout);
    } else {
      verifyError = failureSummary(verified);
    }
    const row = section ? findClaimRow(section, args.session, args.paths) : null;
    if (row) {
      const id = row.match(/r-[0-9a-f]+/)?.[0] ?? 'unknown-id';
      return `Claimed ${id} — verified in pa claims after CLI failure (${failureSummary(res)})`;
    }
    if (verifyError) {
      return `Claim failed AND state could not be verified (${verifyError}):\n${failureSummary(res)}`;
    }
    return `Claim failed, verified absent in pa claims:\n${failureSummary(res)}`;
  },
};

export const pa_release = {
  name: 'pa_release',
  description: 'Release a reservation you claimed, by id (from pa_claim or pa_claims).',
  inputSchema: {
    type: 'object' as const,
    properties: {
      id: { type: 'string', description: 'Reservation id, e.g. r-1a2b3c4d' },
      session: { type: 'string', description: 'Your session label (ownership check)' },
    },
    required: ['id'],
  },
  async handler(args: { id: string; session?: string }): Promise<string> {
    const res = await claimSpawnImpl(['release', args.id, ...(args.session ? ['--session', args.session] : [])]);
    if (res.ok) return res.stdout;
    if (res.code === 3) {
      return `Release refused (exit 3): ${res.stderr.trim()}`;
    }
    if (res.code === 1) {
      return `Release refused as not-found (exit 1): ${res.stderr.trim()}`;
    }
    // Unrecognized failure: the release may have landed before the CLI died —
    // verify against the authoritative listing before reporting failure.
    const verified = await claimSpawnImpl(['claims']);
    if (!verified.ok) {
      return `Release failed AND state could not be verified (${failureSummary(verified)}):\n${failureSummary(res)}`;
    }
    const section = activeReservationsSection(verified.stdout);
    if (!new RegExp(`\\b${escapeRegExp(args.id)}\\b`).test(section)) {
      return `Released ${args.id} — verified absent in pa claims after CLI failure (${failureSummary(res)})`;
    }
    return `Release failed — ${args.id} still active in pa claims:\n${failureSummary(res)}`;
  },
};

export const tools = [
  pa_ref_lookup, pa_claims, pa_maintenance_status, pa_costs, pa_slo_report, pa_recall,
  bus_send, bus_inbox, bus_wait, bus_list, bus_whoami, pa_claim, pa_release,
];
