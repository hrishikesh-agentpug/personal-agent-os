/**
 * Pressure sampler for the dynamic slot governor (2026-09-11; RAM/CPU moved
 * off WMI 2026-09-13). Free physical memory and CPU busy % come straight
 * from Node (`os.freemem()`, `os.cpus()` tick deltas) — no spawn, no
 * timeout, always live. Only disk-queue length still goes through a Win32
 * CIM query, ONE spawn per 60s per process, never per-PID. Why the split:
 * under a WMI backlog (exactly the condition this sampler exists to detect)
 * a single combined query hits its timeout and the WHOLE sample went null,
 * which read as "no evidence ⇒ not pressured" and let the governor hold the
 * pool at the ceiling while the machine was being crushed — the signal
 * starved in the condition it was built to catch. Node-sourced fields can't
 * starve that way. The read API (readPressureSampleCached) is SYNCHRONOUS
 * and returns the cached sample while firing a fire-and-forget disk-queue
 * refresh in the background; the first-ever call returns null for cpuPct
 * only (no prior tick snapshot to diff against) while physFreeMb is live
 * immediately. ZERO timers of any kind. All three fields are individually
 * optional — a missing or unparseable reading is null, never a false zero.
 * Exec conventions for the remaining WMI call follow
 * c-disk-floor-watchdog.ts's defaultExec (windowsHide, a hard timeout +
 * SIGKILL), NOT process-tree.ts's cached default path, which omits
 * windowsHide.
 *
 * macOS exception (2026-11-29): os.freemem() there is only the kernel's FREE
 * page count and excludes reclaimable memory, so a healthy 16 GB Mac read
 * ~320 MB "free" and braked the dispatcher. On darwin physFreeMb is AVAILABLE
 * memory (free + inactive + speculative + purgeable pages) from `vm_stat`,
 * refreshed fire-and-forget (execFile, 2 s timeout, no timers, at most every
 * 5 s) and read back from a cache; no value yet, a stale one (> 15 min), or
 * any failure falls back to os.freemem(). Other platforms are unchanged.
 *
 * Memory is NOT a sizing input here — free physical is only a pressure
 * sensor, which is how swap/pagefile capacity is "counted" by construction.
 */

import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { platform, freemem, cpus, type CpuInfo } from 'node:os';

export type ExecFn = (cmd: string) => Promise<{ stdout: string; stderr: string }>;
/** Runs `vm_stat` and resolves to its stdout. */
export type VmStatFn = () => Promise<string>;

export interface PressureSample {
  physFreeMb: number | null;
  cpuPct: number | null;
  diskQueue: number | null;
  commitFreeMb?: number | null;   // Win32_OperatingSystem.FreeVirtualMemory (KB) / 1024, rounded; null when unread
  /** When commitFreeMb was actually MEASURED (the WMI leg's own clock), carried
   *  forward with it. sampledAtMs moves every TTL tick even when the WMI leg
   *  keeps failing, so it cannot tell a fresh commit reading from a stale one;
   *  memoryAdmission ignores a reading older than COMMIT_SAMPLE_MAX_AGE_MS
   *  (predeploy deep-recheck 2026-10-22). Absent/null = no age known. */
  commitSampledAtMs?: number | null;
  sampledAtMs: number;
}

// Frozen command (SPEC §1.4), disk queue + FreeVirtualMemory now.
// One line, no inner double quotes.
export const PRESSURE_SAMPLE_CMD =
  'powershell -NoProfile -Command "$d=Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk | ' +
  "Where-Object Name -eq '_Total'; $o=Get-CimInstance Win32_OperatingSystem; " +
  '[pscustomobject]@{CurrentDiskQueueLength=$d.CurrentDiskQueueLength;FreeVirtualMemory=$o.FreeVirtualMemory} | ConvertTo-Json -Compress"';

const SAMPLE_TTL_MS = 60_000; // constant, not a knob (S3)

function defaultExec(cmd: string): Promise<{ stdout: string; stderr: string }> {
  return promisify(exec)(cmd, {
    windowsHide: true,
    timeout: 10_000,
    killSignal: 'SIGKILL' as NodeJS.Signals,
  });
}

const VM_STAT_REFRESH_MIN_MS = 5_000;   // at most one vm_stat spawn per 5 s
// The refresh is fired by a read and lands just after it, so the value served
// on the NEXT tick is as old as the gap between ticks. Ticks only happen when a
// slot is requested, so an idle fleet makes that gap minutes long; a tight bound
// would make the first dispatch after every idle spell read os.freemem() (the
// wrong, ~4 GB-low number) and cut the pool. A 15 min bound serves the last
// good reading for that one tick (its own refresh has landed by the next).
const VM_STAT_MAX_AGE_MS = 900_000;

// Absolute path: a daemon with a minimal PATH must not silently lose the reading.
const VM_STAT_PATH = '/usr/bin/vm_stat';

function defaultVmStat(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(VM_STAT_PATH, [], { timeout: 2_000, killSignal: 'SIGKILL' as NodeJS.Signals }, (err, stdout) => {
      if (err) reject(err); else resolve(String(stdout));
    });
  });
}

// Injected deps — production defaults; tests override via _setDepsForTest.
let cached: PressureSample | null = null;
let refreshInFlight = false;
let clock: () => number = Date.now;
let execFn: ExecFn = defaultExec;
let platformFn: () => string = platform;
let freememFn: () => number = freemem;
let cpusFn: () => CpuInfo[] = cpus;
let vmStatFn: VmStatFn = defaultVmStat;
// Last good darwin available-memory reading and when it was taken; plus the
// refresh throttle/in-flight state.
let darwinAvail: { mb: number; atMs: number } | null = null;
let vmStatInFlight = false;
let lastVmStatFireMs: number | null = null;

// Previous tick-total snapshot for the CPU busy-% delta (F2). Reset
// alongside the rest of the module state so a test's second sample starts
// from a known baseline.
let prevCpuTicks: { idle: number; total: number } | null = null;

// Strict: a JSON number must be finite and non-negative; a digits-only
// STRING is accepted (ConvertTo-Json can widen a UInt64); everything else --
// null, undefined, a non-digit string -- is rejected. Number('') is 0, so a
// bare Number() call would turn a missing property into a reading of "0
// free" and fire a brake that has no evidence behind it
// (c-disk-floor-watchdog.ts:77-86, live defect 2026-09-03).
function strictNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return null;
}

// Parses the WMI leg's output. CurrentDiskQueueLength and FreeVirtualMemory are
// sourced from here (F3) -- physFreeMb/cpuPct are always null on a value parsed
// by this function; the merged sample built in readPressureSampleCached fills
// them in live from Node.
export function parsePressureSample(stdout: string, sampledAtMs: number): PressureSample | null {
  const trimmed = String(stdout).trim();
  if (trimmed === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) parsed = parsed[0];
  if (typeof parsed !== 'object' || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const diskQueue = strictNum(obj.CurrentDiskQueueLength);
  const freeVmKb = strictNum(obj.FreeVirtualMemory);
  const commitFreeMb = freeVmKb !== null ? Math.round(freeVmKb / 1024) : null;
  return {
    physFreeMb: null, cpuPct: null, diskQueue, commitFreeMb,
    commitSampledAtMs: commitFreeMb !== null ? sampledAtMs : null,
    sampledAtMs,
  };
}

// Parses `vm_stat` output into available MB = (free + inactive + speculative +
// purgeable) pages * page size. The page size comes from the header (16384 on
// Apple silicon, 4096 on Intel) -- never hardcoded. null when the header or any
// of the four counters is missing/unparseable, or the page size is not positive.
export function parseVmStatAvailableMb(stdout: string): number | null {
  const text = String(stdout);
  const hdr = /page size of (\d+) bytes/.exec(text);
  if (hdr === null) return null;
  const pageSize = Number(hdr[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  let pages = 0;
  for (const label of ['free', 'inactive', 'speculative', 'purgeable']) {
    const m = new RegExp(`^Pages ${label}:\\s+(\\d+)\\.?\\s*$`, 'm').exec(text);
    if (m === null) return null;
    pages += Number(m[1]);
  }
  return Math.round((pages * pageSize) / 1048576);
}

// Fire-and-forget darwin refresh: no timers, at most one outstanding spawn,
// at most one per VM_STAT_REFRESH_MIN_MS. A failure or bad parse keeps the
// previous value (which then simply ages out via VM_STAT_MAX_AGE_MS).
function fireVmStatRefresh(): void {
  const now = clock();
  if (vmStatInFlight) return;
  if (lastVmStatFireMs !== null && now - lastVmStatFireMs < VM_STAT_REFRESH_MIN_MS) return;
  vmStatInFlight = true;
  lastVmStatFireMs = now;
  let p: Promise<string>;
  try { p = vmStatFn(); } catch { vmStatInFlight = false; return; }
  p.then((out) => {
      const mb = parseVmStatAvailableMb(out);
      if (mb !== null) darwinAvail = { mb, atMs: clock() };
    })
    .catch(() => { /* vm_stat failure: keep the previous value, fall back when stale */ })
    .finally(() => { vmStatInFlight = false; });
}

// os.freemem() is bytes; the rest of the module (and the governor's env
// knobs) work in MB, matching the old WMI leg's KB->MB rounding.
function readPhysFreeMb(): number {
  if (platformFn() === 'darwin') {
    try {
      fireVmStatRefresh();
      if (darwinAvail !== null && clock() - darwinAvail.atMs <= VM_STAT_MAX_AGE_MS) return darwinAvail.mb;
    } catch { /* never throw from the sampler: fall through to freemem */ }
  }
  return Math.round(freememFn() / 1024 / 1024);
}

// Busy % from the delta between this call's cpu tick totals and the
// previous call's (F2). The first-ever call has no prior snapshot to diff
// against, so it returns null -- exactly how a missing WMI field was
// treated before (never a false zero).
function computeCpuPct(): number | null {
  const infos = cpusFn();
  let idle = 0;
  let total = 0;
  for (const c of infos) {
    idle += c.times.idle;
    total += c.times.idle + c.times.user + c.times.nice + c.times.sys + c.times.irq;
  }
  const prev = prevCpuTicks;
  prevCpuTicks = { idle, total };
  if (prev === null) return null;
  const totalDelta = total - prev.total;
  if (totalDelta <= 0) return null; // guard a zero/negative delta (no time elapsed)
  const idleDelta = idle - prev.idle;
  return Math.round((1 - idleDelta / totalDelta) * 100);
}

// Disk-queue leg only: async, WMI-sourced, win32-only, at most one spawn
// outstanding. A failed parse or exec keeps the PREVIOUS diskQueue value in
// the currently-cached sample rather than clearing it; the TTL alone
// decides when to try again.
function fireRefresh(): void {
  if (refreshInFlight) return; // in-flight guard: at most ONE spawn outstanding
  refreshInFlight = true;
  execFn(PRESSURE_SAMPLE_CMD)
    .then(({ stdout }) => {
      const parsed = parsePressureSample(stdout, clock());
      if (parsed !== null && cached !== null) {
        if (parsed.diskQueue !== null) cached = { ...cached, diskQueue: parsed.diskQueue };
        if (parsed.commitFreeMb !== null) {
          cached = { ...cached, commitFreeMb: parsed.commitFreeMb, commitSampledAtMs: parsed.commitSampledAtMs };
        }
      }
    })
    .catch(() => { /* exec failure: same policy as a failed parse */ })
    .finally(() => { refreshInFlight = false; });
}

// SYNCHRONOUS. physFreeMb/cpuPct are Node-native reads with no spawn and no
// timeout, so they are recomputed every TTL tick regardless of whether the
// WMI disk-queue / FreeVirtualMemory leg below ever completes -- a WMI backlog
// can no longer blind the whole sample the way it did when all three fields
// shared one query. diskQueue and commitFreeMb are carried forward from the
// previous cached sample (or null if there is none yet) until fireRefresh's
// async result lands.
export function readPressureSampleCached(): PressureSample | null {
  const now = clock();
  if (cached === null || now - cached.sampledAtMs >= SAMPLE_TTL_MS) {
    const physFreeMb = readPhysFreeMb();
    const cpuPct = computeCpuPct();
    const diskQueue = cached !== null ? cached.diskQueue : null;
    const commitFreeMb = cached !== null ? cached.commitFreeMb : null;
    const commitSampledAtMs = cached !== null ? cached.commitSampledAtMs : null;
    cached = { physFreeMb, cpuPct, diskQueue, commitFreeMb, commitSampledAtMs, sampledAtMs: now };
    if (platformFn() === 'win32') fireRefresh(); // no spawn off win32 (F4)
  }
  return cached;
}

export function _setDepsForTest(deps: {
  clock?: () => number;
  exec?: ExecFn;
  platform?: () => string;
  freemem?: () => number;
  cpus?: () => CpuInfo[];
  vmStat?: VmStatFn;
}): void {
  if (deps.clock !== undefined) clock = deps.clock;
  if (deps.exec !== undefined) execFn = deps.exec;
  if (deps.platform !== undefined) platformFn = deps.platform;
  if (deps.freemem !== undefined) freememFn = deps.freemem;
  if (deps.cpus !== undefined) cpusFn = deps.cpus;
  if (deps.vmStat !== undefined) vmStatFn = deps.vmStat;
}

export function _resetForTest(): void {
  cached = null;
  refreshInFlight = false;
  clock = Date.now;
  execFn = defaultExec;
  platformFn = platform;
  freememFn = freemem;
  cpusFn = cpus;
  prevCpuTicks = null;
  vmStatFn = defaultVmStat;
  darwinAvail = null;
  vmStatInFlight = false;
  lastVmStatFireMs = null;
}

export function _cacheForTest(): PressureSample | null {
  return cached;
}
