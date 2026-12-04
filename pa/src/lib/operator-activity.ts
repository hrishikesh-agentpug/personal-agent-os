/**
 * Operator-activity library (idle gate, phase 2, docs/idle-gate.md).
 *
 * Reads six sources in a fixed, cheapest-first order and produces one
 * verdict: is the operator active right now? Callers (the skill and
 * maintenance idle-gate consumers) pass idleAfterMs/inputSource resolved
 * from config; this module never reads config, idle-gate.ts, scheduler.ts
 * or the maintenance modules itself.
 */
import { execFile } from 'child_process';
import { open } from 'fs/promises';
import os from 'os';
import { join } from 'path';
import { blackboard } from '../blackboard.js';
import { voiceInboxLastOperatorActivityMs } from './voice-inbox-ledger.js';
import { readBusRegistryStrict, readBusCursor, type BusRegistry } from './bus-queue.js';
import { isProcessAlive } from '../worker-pids.js';
import { readLiveOwners, type LiveOwner } from './observations.js';
import { paHome } from '../paths.js';

export const DEFAULT_IDLE_AFTER_MS = 30 * 60_000;   // DEFAULT_IDLE_AFTER_MINUTES * 60_000
export const ACTIVITY_CACHE_TTL_MS = 50_000;        // one evaluation per ~60 s lane tick, shared across lanes
export const INPUT_PROBE_TIMEOUT_MS = 5_000;
export const ARCHIVE_TAIL_BYTES = 262_144;          // 256 KiB
export const ACTIVITY_CODEX_BUDGET_MS = 1_000;
export const OPERATOR_DISPATCH_PREFIXES: readonly string[] = ['topic-', 'task-'];
export const INTERACTIVE_BUS_CAPABILITIES: readonly string[] = ['hooks', 'acp'];

export type ActivitySource = 'dispatch' | 'archive' | 'ledger' | 'bus' | 'observed' | 'input';
export type ActivityReadStatus = 'ok' | 'unavailable' | 'error';

export interface ActivityReading {
  source: ActivitySource;
  status: ActivityReadStatus;
  lastActiveMs: number | null;
  detail?: string;
}

export interface OperatorActivity {
  active: boolean;
  reason: string;
  lastActiveMs: number | null;
  evaluatedAtMs: number;
  idleAfterMs: number;
  readings: ActivityReading[];
}

export interface ActivityDeps {
  getActiveLocksFn?: () => Promise<Array<{ resource: string }>>;
  archivePathFn?: () => string;
  ledgerLastActivityFn?: () => number | null;
  readBusRegistryFn?: () => Promise<BusRegistry>;
  readBusCursorFn?: (addr: string) => Promise<{ last_event_at?: string } | null>;
  isProcessAliveFn?: (pid: number) => boolean;
  readLiveOwnersFn?: (
    paths: null,
    windowMs: number,
    opts: { now: number; includeCodex: boolean; codexBudgetMs: number },
  ) => Promise<Map<string, LiveOwner[]>>;
  inputIdleMsFn?: () => Promise<number>;
  platformFn?: () => NodeJS.Platform;
}

export interface OperatorActivityOptions {
  now?: number;
  idleAfterMs?: number;
  inputSource?: 'auto' | 'off';
  deps?: ActivityDeps;
  noCache?: boolean;
}

export type OperatorActivityFn = (o: {
  now: number;
  idleAfterMs: number;
  inputSource: 'auto' | 'off';
}) => Promise<OperatorActivity>;

export function conversationArchivePath(): string {
  return join(paHome(), 'conversation-history.jsonl');
}

/** Bot ConversationTurn shape (projects/telegram-bot/src/types.ts): role: 'user'|'assistant', ISO timestamp. */
export async function readLastUserTurnMs(path: string, tailBytes: number = ARCHIVE_TAIL_BYTES): Promise<number | null> {
  let fh;
  try {
    fh = await open(path, 'r');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    let lines = text.split('\n');
    if (start > 0) lines = lines.slice(1);
    let oldestMs: number | undefined;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = typeof rec?.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
      if (Number.isFinite(ts)) {
        if (oldestMs === undefined || ts < oldestMs) oldestMs = ts;
        if (rec.role === 'user') return ts;
      }
    }
    if (start > 0 && oldestMs !== undefined) return oldestMs;
    return null;
  } finally {
    await fh.close();
  }
}

const INPUT_PROBE_SCRIPT = [
  'Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class PaIdleProbe {',
  '  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
  '  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
  '  public static long IdleMs() {',
  '    LASTINPUTINFO l = new LASTINPUTINFO(); l.cbSize = (uint)Marshal.SizeOf(l);',
  '    if (!GetLastInputInfo(ref l)) return -1;',
  '    return (long)unchecked((uint)Environment.TickCount - l.dwTime);',
  '  }',
  '}',
  '"@',
  '[PaIdleProbe]::IdleMs()',
].join('\r\n');

export async function readWindowsInputIdleMs(): Promise<number> {
  const exe = process.env.WINDIR
    ? `${process.env.WINDIR}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
    : 'powershell.exe';
  const encoded = Buffer.from(INPUT_PROBE_SCRIPT, 'utf16le').toString('base64');
  return new Promise<number>((resolve, reject) => {
    execFile(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: INPUT_PROBE_TIMEOUT_MS, encoding: 'utf8' },
      (err, stdout) => {
        if (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const trimmed = (stdout ?? '').trim();
        if (!/^\d+$/.test(trimmed)) {
          reject(new Error(`unexpected input-probe output: ${JSON.stringify(trimmed)}`));
          return;
        }
        resolve(Number(trimmed));
      },
    );
  });
}

interface CacheEntry {
  promise: Promise<OperatorActivity>;
  result?: OperatorActivity;
}

const activityCache = new Map<string, CacheEntry>();

export function _resetActivityCacheForTest(): void {
  activityCache.clear();
}

async function readSource<T extends ActivitySource>(
  source: T,
  fn: () => Promise<{ status: ActivityReadStatus; lastActiveMs: number | null; detail?: string }>,
): Promise<ActivityReading> {
  try {
    const r = await fn();
    return { source, status: r.status, lastActiveMs: r.lastActiveMs, ...(r.detail !== undefined ? { detail: r.detail } : {}) };
  } catch (err: any) {
    const message = err?.message ?? String(err);
    return { source, status: 'error', lastActiveMs: null, detail: message.slice(0, 200) };
  }
}

async function evaluateActivity(now: number, idleAfterMs: number, inputSource: 'auto' | 'off', deps: ActivityDeps): Promise<OperatorActivity> {
  const getActiveLocksFn = deps.getActiveLocksFn ?? (() => blackboard.getActiveLocks());
  const archivePathFn = deps.archivePathFn ?? conversationArchivePath;
  const ledgerLastActivityFn = deps.ledgerLastActivityFn ?? voiceInboxLastOperatorActivityMs;
  const readBusRegistryFn = deps.readBusRegistryFn ?? readBusRegistryStrict;
  const readBusCursorFn = deps.readBusCursorFn ?? readBusCursor;
  const isProcessAliveFn = deps.isProcessAliveFn ?? isProcessAlive;
  const readLiveOwnersFn = deps.readLiveOwnersFn ?? ((paths: null, windowMs: number, opts: any) => readLiveOwners(paths, windowMs, opts));
  const inputIdleMsFn = deps.inputIdleMsFn ?? readWindowsInputIdleMs;
  const platformFn = deps.platformFn ?? (() => os.platform());

  const readings: ActivityReading[] = [];

  function verdictFor(r: ActivityReading): { active: boolean; reason: string; lastActiveMs: number | null } | null {
    if (r.status === 'error') {
      return { active: true, reason: `unknown: ${r.source} unreadable (${r.detail})`, lastActiveMs: null };
    }
    if (r.status === 'ok' && r.lastActiveMs !== null && now - r.lastActiveMs < idleAfterMs) {
      const reason = r.source === 'dispatch'
        ? `operator dispatch in flight (${r.detail})`
        : `${r.source} activity ${Math.max(0, Math.round((now - r.lastActiveMs) / 60_000))} min ago`;
      return { active: true, reason, lastActiveMs: r.lastActiveMs };
    }
    return null;
  }

  // 1. dispatch
  {
    const r = await readSource('dispatch', async () => {
      const locks = await getActiveLocksFn();
      const hit = locks.find((l) => OPERATOR_DISPATCH_PREFIXES.some((p) => l.resource.startsWith(p)));
      return { status: 'ok' as const, lastActiveMs: hit ? now : null, detail: hit?.resource };
    });
    readings.push(r);
    const v = verdictFor(r);
    if (v) return { ...v, evaluatedAtMs: now, idleAfterMs, readings };
  }

  // 2. archive
  {
    const r = await readSource('archive', async () => ({ status: 'ok' as const, lastActiveMs: await readLastUserTurnMs(archivePathFn()) }));
    readings.push(r);
    const v = verdictFor(r);
    if (v) return { ...v, evaluatedAtMs: now, idleAfterMs, readings };
  }

  // 3. ledger
  {
    const r = await readSource('ledger', async () => ({ status: 'ok' as const, lastActiveMs: ledgerLastActivityFn() }));
    readings.push(r);
    const v = verdictFor(r);
    if (v) return { ...v, evaluatedAtMs: now, idleAfterMs, readings };
  }

  // 4. bus
  {
    const r = await readSource('bus', async () => {
      const registry = await readBusRegistryFn();
      let lastActiveMs: number | null = null;
      let detail: string | undefined;
      for (const [addr, entry] of Object.entries(registry)) {
        if (!entry.capabilities.some((c) => INTERACTIVE_BUS_CAPABILITIES.includes(c))) continue;
        if (typeof entry.pid !== 'number' || !isProcessAliveFn(entry.pid)) continue;
        const cursor = await readBusCursorFn(addr);
        const t = Date.parse(cursor?.last_event_at ?? '');
        if (Number.isFinite(t) && (lastActiveMs === null || t > lastActiveMs)) {
          lastActiveMs = t;
          detail = addr;
        }
      }
      return { status: 'ok' as const, lastActiveMs, detail };
    });
    readings.push(r);
    const v = verdictFor(r);
    if (v) return { ...v, evaluatedAtMs: now, idleAfterMs, readings };
  }

  // 5. observed
  {
    const r = await readSource('observed', async () => {
      const map = await readLiveOwnersFn(null, idleAfterMs, { now, includeCodex: true, codexBudgetMs: ACTIVITY_CODEX_BUDGET_MS });
      let lastActiveMs: number | null = null;
      let detail: string | undefined;
      for (const owners of map.values()) {
        for (const owner of owners) {
          if (owner.owner.source === 'window') continue;
          if (lastActiveMs === null || owner.lastTouchMs > lastActiveMs) {
            lastActiveMs = owner.lastTouchMs;
            detail = owner.owner.session;
          }
        }
      }
      return { status: 'ok' as const, lastActiveMs, detail };
    });
    readings.push(r);
    const v = verdictFor(r);
    if (v) return { ...v, evaluatedAtMs: now, idleAfterMs, readings };
  }

  // 6. input
  {
    const r = await readSource('input', async () => {
      if (inputSource === 'off' || platformFn() !== 'win32') {
        return { status: 'unavailable' as const, lastActiveMs: null };
      }
      const idleMs = await inputIdleMsFn();
      return { status: 'ok' as const, lastActiveMs: now - idleMs };
    });
    readings.push(r);
    const v = verdictFor(r);
    if (v) return { ...v, evaluatedAtMs: now, idleAfterMs, readings };
  }

  const okReadings = readings.filter((r) => r.status === 'ok');
  if (okReadings.length === 0) {
    return { active: true, reason: 'no activity source available', evaluatedAtMs: now, idleAfterMs, readings, lastActiveMs: null };
  }
  const maxLastActiveMs = okReadings.reduce<number | null>((acc, r) => {
    if (r.lastActiveMs === null) return acc;
    return acc === null || r.lastActiveMs > acc ? r.lastActiveMs : acc;
  }, null);
  return {
    active: false,
    reason: `idle: no operator activity in the last ${Math.round(idleAfterMs / 60_000)} min`,
    evaluatedAtMs: now,
    idleAfterMs,
    readings,
    lastActiveMs: maxLastActiveMs,
  };
}

export async function operatorActivity(opts: OperatorActivityOptions = {}): Promise<OperatorActivity> {
  const now = opts.now ?? Date.now();
  const idleAfterMs = opts.idleAfterMs ?? DEFAULT_IDLE_AFTER_MS;
  const inputSource = opts.inputSource ?? 'auto';

  if (opts.deps === undefined && opts.noCache !== true) {
    const key = `${idleAfterMs}|${inputSource}`;
    const entry = activityCache.get(key);
    if (entry?.result && now - entry.result.evaluatedAtMs >= 0 && now - entry.result.evaluatedAtMs < ACTIVITY_CACHE_TTL_MS) {
      return entry.result;
    }
    if (entry && !entry.result) {
      return entry.promise;
    }
    const promise = evaluateActivity(now, idleAfterMs, inputSource, {});
    const newEntry: CacheEntry = { promise };
    activityCache.set(key, newEntry);
    const result = await promise;
    newEntry.result = result;
    return result;
  }

  return evaluateActivity(now, idleAfterMs, inputSource, opts.deps ?? {});
}
